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

test("works in a realm that has no web APIs", async () => {
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/../src/index.ts`],
		format: "cjs",
	});
	const context = createContext({module: {exports: {}}});
	runInContext(await build.outputs[0].text(), context);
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
