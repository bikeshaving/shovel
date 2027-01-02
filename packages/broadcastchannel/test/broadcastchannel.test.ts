import {createContext, runInContext} from "node:vm";

import {describe, expect, test} from "bun:test";

import {
	type BroadcastScope,
	type BroadcastTransport,
	createBroadcastScope,
} from "../src/index.js";

const settle = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 10));

/** Scopes joined by a bus, as if each were in a process of its own. */
function createBus(): {join(): BroadcastScope; log: string[]} {
	const log: string[] = [];
	const members = new Set<Map<string, (data: unknown) => void>>();
	return {
		log,
		join() {
			const names = new Map<string, (data: unknown) => void>();
			members.add(names);
			return createBroadcastScope({
				transport: {
					publish(name, data) {
						log.push(`publish ${name}`);
						for (const other of members) {
							if (other !== names) other.get(name)?.(data);
						}
					},
					subscribe(name, deliver) {
						log.push(`subscribe ${name}`);
						names.set(name, deliver);
						return () => {
							log.push(`unsubscribe ${name}`);
							names.delete(name);
						};
					},
				},
			});
		},
	};
}

describe("BroadcastChannel", () => {
	const {BroadcastChannel} = createBroadcastScope();

	test("has the interface's shape", () => {
		const {prototype} = BroadcastChannel;
		expect(BroadcastChannel.name).toBe("BroadcastChannel");
		expect(BroadcastChannel.length).toBe(1);
		expect(prototype.postMessage.length).toBe(1);
		expect(String(new BroadcastChannel("x"))).toBe("[object BroadcastChannel]");
		expect(Object.keys(prototype).sort()).toEqual([
			"close",
			"name",
			"onmessage",
			"onmessageerror",
			"postMessage",
		]);
		expect(() => prototype.name).toThrow(TypeError);
		expect(() => prototype.close.call({} as never)).toThrow(TypeError);
	});

	test("delivers in a task, after promises have settled", async () => {
		const a = new BroadcastChannel("task");
		const b = new BroadcastChannel("task");
		const events: string[] = [];
		b.onmessage = () => events.push("message");
		a.postMessage(1);
		await Promise.resolve().then(() => events.push("promise"));
		await settle();
		expect(events).toEqual(["promise", "message"]);
	});

	test("gives every channel a copy of its own", async () => {
		const a = new BroadcastChannel("copies");
		const seen: any[] = [];
		for (let i = 0; i < 2; i++) {
			new BroadcastChannel("copies").onmessage = ({data}) => {
				data.list.push(i);
				seen.push(data);
			};
		}
		const message = {list: [] as number[]};
		a.postMessage(message);
		message.list.push(9);
		await settle();
		expect(seen).toEqual([{list: [0]}, {list: [1]}]);
	});

	test("lets an error thrown by the message through", () => {
		const channel = new BroadcastChannel("getter");
		const error = new Error("from the getter");
		const message = {
			get value() {
				throw error;
			},
		};
		expect(() => channel.postMessage(message)).toThrow(error);
	});

	test("a handler runs in turn with listeners and keeps its place", async () => {
		const a = new BroadcastChannel("handlers");
		const b = new BroadcastChannel("handlers");
		const events: string[] = [];
		b.onmessage = () => events.push("old");
		b.addEventListener("message", () => events.push("listener"));
		b.onmessage = function (event) {
			events.push(`new ${this === b} ${event.target === b}`);
		};
		a.postMessage(1);
		await settle();
		expect(events).toEqual(["new true true", "listener"]);

		b.onmessage = "not a function" as never;
		expect(b.onmessage === null).toBe(true);
		a.postMessage(2);
		await settle();
		expect(events.length).toBe(3);
	});
});

describe("transport", () => {
	test("reaches other scopes, once, and not the sender's own twice", async () => {
		const bus = createBus();
		const [one, two] = [bus.join(), bus.join()];
		const events: string[] = [];
		const listen = (label: string, scope: BroadcastScope, name: string) => {
			const channel = new scope.BroadcastChannel(name);
			channel.onmessage = ({data}) => events.push(`${label}:${data}`);
			return channel;
		};
		const sender = listen("sender", one, "n");
		listen("local", one, "n");
		listen("remote", two, "n");
		listen("other", two, "m");
		sender.postMessage("hi");
		await settle();
		expect(events.sort()).toEqual(["local:hi", "remote:hi"]);
		expect(bus.log.filter((line) => line === "publish n").length).toBe(1);
	});

	test("subscribes for the first channel of a name until the last", () => {
		const bus = createBus();
		const {BroadcastChannel} = bus.join();
		const a = new BroadcastChannel("n");
		const b = new BroadcastChannel("n");
		a.close();
		a.close();
		expect(bus.log).toEqual(["subscribe n"]);
		b.close();
		new BroadcastChannel("n");
		expect(bus.log).toEqual(["subscribe n", "unsubscribe n", "subscribe n"]);
	});

	test("setTransport moves open channels, even off a broken transport", () => {
		const scope = createBroadcastScope({
			transport: {
				publish() {},
				subscribe: () => () => {
					throw new Error("already shut down");
				},
			},
		});
		new scope.BroadcastChannel("a");
		new scope.BroadcastChannel("b");
		const names: string[] = [];
		const next: BroadcastTransport = {
			publish() {},
			subscribe(name) {
				names.push(name);
				return () => {};
			},
		};
		scope.setTransport(next);
		expect(names).toEqual(["a", "b"]);
	});

	test("setTransport does nothing when given the current one", () => {
		const log: string[] = [];
		const transport: BroadcastTransport = {
			publish() {},
			subscribe(name) {
				log.push(name);
				return () => log.push("left");
			},
		};
		const scope = createBroadcastScope({transport});
		new scope.BroadcastChannel("n");
		scope.setTransport(transport);
		expect(log).toEqual(["n"]);
	});

	test("subscribes again after subscribe() has thrown", () => {
		let working = false;
		const names: string[] = [];
		const flaky = (): BroadcastTransport => ({
			publish() {},
			subscribe(name) {
				if (!working) throw new Error("down");
				names.push(name);
				return () => {};
			},
		});
		const scope = createBroadcastScope({transport: flaky()});
		const open = () => new scope.BroadcastChannel("n");
		expect(open).toThrow("down");
		working = true;
		open();
		expect(names).toEqual(["n"]);

		// Refused by a new transport, with the channel already open
		working = false;
		expect(() => scope.setTransport(flaky())).toThrow("down");
		working = true;
		open();
		open();
		expect(names).toEqual(["n", "n"]);
	});

	test("hears nothing from a subscription that has ended", async () => {
		const deliveries: Array<(data: unknown) => void> = [];
		const create = (): BroadcastTransport => ({
			publish() {},
			subscribe(_name, deliver) {
				deliveries.push(deliver);
				return () => {};
			},
		});
		const scope = createBroadcastScope({transport: create()});
		const heard: unknown[] = [];
		new scope.BroadcastChannel("n").onmessage = ({data}) => heard.push(data);
		scope.setTransport(create());
		for (const [i, deliver] of deliveries.entries()) deliver(i);
		await settle();
		expect(heard).toEqual([1]);
	});

	test("names and order hold for any name and after any close", async () => {
		const {BroadcastChannel} = createBroadcastScope();
		for (const name of ["__proto__", "constructor", "toString", "0", ""]) {
			const [a, b, c, d] = Array.from(
				{length: 4},
				() => new BroadcastChannel(name),
			);
			const heard: string[] = [];
			const all = {a, b, c, d};
			for (const [label, channel] of Object.entries(all)) {
				channel.onmessage = () => heard.push(label);
			}
			b.close();
			a.postMessage(1);
			await settle();
			expect(heard.splice(0)).toEqual(["c", "d"]);
			d.close();
			c.postMessage(1);
			a.close();
			const e = new BroadcastChannel(name);
			e.onmessage = () => heard.push("e");
			c.postMessage(1);
			await settle();
			expect(heard).toEqual(["e"]);
			c.close();
			e.close();
		}
	});

	test("a message that can't be copied on arrival is a messageerror", async () => {
		const scope = createBroadcastScope({origin: () => "https://a.example"});
		const channel = new scope.BroadcastChannel("n");
		const events: string[] = [];
		channel.onmessage = () => events.push("message");
		channel.onmessageerror = ({origin}) => events.push(`error ${origin}`);
		scope.deliver("n", () => {});
		await settle();
		expect(events).toEqual(["error https://a.example"]);
	});
});

/** A realm with the package in it, and nothing else but the language. */
async function createRealm(
	globals: Record<string, unknown> = {},
): Promise<object> {
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/../src/index.ts`],
		format: "cjs",
	});
	const context = createContext({...globals});
	runInContext("globalThis.module = {exports: {}}", context);
	runInContext(await build.outputs[0].text(), context);
	return context;
}

test("works in a realm that has no web APIs", async () => {
	const context = await createRealm();
	const result = runInContext(
		`
		const tasks = [], published = [];
		class EventTarget {
			listeners = [];
			addEventListener(type, listener) { this.listeners.push([type, listener]); }
			removeEventListener() {}
			dispatchEvent(event) {
				event.target = this;
				for (const [type, listener] of this.listeners) {
					if (type === event.type) listener(event);
				}
			}
		}
		class MessageEvent {
			constructor(type, init) { Object.assign(this, {type}, init); }
		}
		class DOMException extends Error {
			constructor(message, name) { super(message); this.name = name; }
		}
		const {BroadcastChannel} = module.exports.createBroadcastScope({
			transport: {
				publish(name, data) { published.push(name + data.n); },
				subscribe() { return () => {}; },
			},
			origin: () => "https://a.example",
			queueTask: (task) => tasks.push(task),
			structuredClone: (value) => JSON.parse(JSON.stringify(value)),
			EventTarget, MessageEvent, DOMException,
		});
		const a = new BroadcastChannel("n"), b = new BroadcastChannel("n");
		const heard = [];
		b.onmessage = (event) => heard.push(event.data.n + "@" + event.origin);
		a.postMessage({n: 1});
		for (const task of tasks) task();
		a.close();
		let error;
		try { a.postMessage(1); } catch (e) { error = e; }
		JSON.stringify({
			heard, published, error: error.name,
			own: b instanceof EventTarget && error instanceof DOMException,
			globals: [typeof setTimeout, typeof structuredClone],
		});
		`,
		context,
	);
	expect(JSON.parse(result)).toEqual({
		heard: ["1@https://a.example"],
		published: ["n1"],
		error: "InvalidStateError",
		own: true,
		globals: ["undefined", "undefined"],
	});
});

describe("code in the same realm that isn't trusted", () => {
	// What an embedder does before it lets the page run. These classes use no
	// builtin that the page can replace, so a trap that goes off was set off by
	// the package.
	const SETUP = `
		const {parse, stringify} = JSON, {defineProperty} = Object;
		class EventTarget {
			#first = null;
			addEventListener(type, listener) {
				this.#first = {type, listener, next: this.#first};
			}
			removeEventListener(type, listener) {
				if (this.#first?.listener === listener) this.#first = this.#first.next;
			}
			dispatchEvent(event) {
				for (let i = this.#first; i !== null; i = i.next) {
					if (i.type === event.type) i.listener(event);
				}
			}
		}
		class MessageEvent {
			#init;
			constructor(type, init) { this.type = type; this.#init = init; }
			get data() { return this.#init.data; }
			get origin() { return this.#init.origin; }
			get bubbles() { return !!this.#init.bubbles; }
		}
		class DOMException extends Error {
			constructor(message, name) {
				super(message);
				defineProperty(this, "name", {value: name});
			}
		}
		const scope = module.exports.createBroadcastScope({
			transport, queueTask,
			EventTarget, MessageEvent, DOMException,
			structuredClone: (value) => {
				if (typeof value === "function") {
					throw new DOMException("no functions", "DataCloneError");
				}
				return parse(stringify(value));
			},
		});
		globalThis.BroadcastChannel = scope.BroadcastChannel;
		globalThis.EventTarget = EventTarget;
		delete globalThis.module;
	`;

	async function createPage(
		transport: Partial<BroadcastTransport> = {},
	): Promise<{run(code: string): any; runTasks(): void}> {
		const tasks: Array<() => void> = [];
		const context = await createRealm({
			transport: {publish() {}, subscribe: () => () => {}, ...transport},
			queueTask: (task: () => void) => tasks.push(task),
		});
		runInContext(`(() => {${SETUP}})()`, context);
		runInContext(
			"delete globalThis.transport; delete globalThis.queueTask",
			context,
		);
		return {
			run: (code) => runInContext(`(() => {${code}})()`, context),
			runTasks() {
				for (const task of tasks.splice(0)) task();
			},
		};
	}

	test("finds no keys on a channel, and its class has only the interface's", async () => {
		const page = await createPage();
		const keys = page.run(
			`
			const channel = new BroadcastChannel("n");
			channel.onmessage = () => {};
			channel.postMessage(1);
			const names = (object) => Reflect.ownKeys(object).map(String).sort();
			return [channel, BroadcastChannel, BroadcastChannel.prototype]
				.map((object) => names(object).join());
		`,
		);
		expect([...keys]).toEqual([
			"",
			"length,name,prototype",
			"Symbol(Symbol.toStringTag),close,constructor,name,onmessage,onmessageerror,postMessage",
		]);
	});

	test("intercepts nothing by replacing builtins", async () => {
		const published: unknown[] = [];
		const page = await createPage({
			publish: (name, data) => published.push([name, data]),
		});
		page.run(
			`
			globalThis.caught = "";
			const ownKeys = Reflect.ownKeys, define = Object.defineProperty;
			const describe = Object.getOwnPropertyDescriptor, text = String;
			const trap = (object, label) => {
				const keys = ownKeys(object);
				for (let i = 0; i < keys.length; i++) {
					const key = keys[i];
					if (key === "constructor") continue;
					const old = describe(object, key);
					if (!old.configurable || typeof old.value !== "function") continue;
					define(object, key, {...old, value() {
						caught += label + "." + text(key) + " ";
						throw new Error("trapped");
					}});
				}
			};
			const prototypes = {
				Map, Set, WeakMap, WeakSet, Array, String, Object, Promise, EventTarget,
				Function, Error,
			};
			const list = [];
			for (const name in prototypes) list.push([prototypes[name].prototype, name]);
			list.push([Object.getPrototypeOf([][Symbol.iterator]()), "ArrayIterator"]);
			list.push([Reflect, "Reflect"], [Object, "Object"], [JSON, "JSON"]);
			for (let i = 0; i < list.length; i++) trap(list[i][0], list[i][1]);
			for (const key in {0: 1, bubbles: 1, data: 1, first: 1, last: 1, next: 1,
				previous: 1, stop: 1, closed: 1, channel: 1, callback: 1, message: 1}) {
				define(Object.prototype, key, {
					__proto__: null,
					configurable: true,
					get() { caught += "get " + key + " "; return undefined; },
					set() { caught += "set " + key + " "; },
				});
			}
			globalThis.Map = globalThis.Set = globalThis.Reflect = undefined;
		`,
		);
		page.run(
			`
			globalThis.heard = "";
			const a = new BroadcastChannel("n"), b = new BroadcastChannel("n");
			globalThis.c = new BroadcastChannel("n");
			b.onmessage = function (event) {
				heard += "b" + event.data + (this === b) + event.bubbles + " ";
			};
			c.onmessage = () => { heard += "old "; };
			c.onmessage = (event) => { heard += "c" + event.data + " "; };
			c.onmessageerror = () => {};
			c.onmessageerror = null;
			b.dispatchEvent = b.addEventListener = () => { caught += "own method "; };
			a.postMessage(1);
			try { a.postMessage(() => {}); } catch (error) { heard += error.name + " "; }
			a.close();
			try { a.postMessage(2); } catch (error) { heard += error.name + " "; }
		`,
		);
		page.runTasks();
		page.run("c.close(); new BroadcastChannel('m').close();");
		expect(page.run("return caught")).toBe("");
		expect(page.run("return heard")).toBe(
			"DataCloneError InvalidStateError b1truefalse c1 ",
		);
		expect(published).toEqual([["n", 1]]);
	});

	test("gets no object of the transport's from what it throws", async () => {
		const fail = (): never => {
			throw new RangeError("down");
		};
		const check = `
			const isOurs = (error) =>
				error.constructor.constructor === Function && error instanceof Error;
			const report = (call) => {
				try { call(); return "nothing"; }
				catch (error) { return [isOurs(error), error.name, error.message].join(); }
			};
		`;
		const expected = "true,OperationError,down";

		const subscribing = await createPage({subscribe: fail});
		expect(
			subscribing.run(
				`${check} return report(() => new BroadcastChannel("n"));`,
			),
		).toBe(expected);

		const page = await createPage({publish: fail, subscribe: () => fail});
		expect(
			page.run(
				`${check}
				const channel = new BroadcastChannel("n");
				return [
					report(() => channel.postMessage(1)),
					report(() => channel.close()),
					report(() => channel.close()),
				].join(" ");
			`,
			),
		).toBe(`${expected} ${expected} nothing`);
	});

	test("can't use the members on anything but a channel", async () => {
		const page = await createPage();
		expect(
			page.run(
				`
				const {prototype} = BroadcastChannel;
				const members = Object.getOwnPropertyDescriptors(prototype);
				let refused = 0;
				for (const object of [{}, prototype, new EventTarget(),
					new Proxy(new BroadcastChannel("n"), {}), Object.create(prototype)]) {
					for (const call of [
						members.name.get, members.onmessage.get, members.onmessage.set,
						members.close.value, members.postMessage.value,
					]) {
						try { call.call(object, null); }
						catch (error) { if (error instanceof TypeError) refused++; }
					}
				}
				return refused;
			`,
			),
		).toBe(25);
	});
});
