/**
 * BroadcastChannel Tests
 */

import {afterEach, describe, expect, it} from "bun:test";

import type {BroadcastChannelBackend} from "../src/internal/broadcast-channel-backend.js";
import {
	deliverBroadcastMessage,
	drainBroadcastMessages,
	hasBroadcastChannelBackend,
	setBroadcastChannelBackend,
	setBroadcastChannelRelay,
	ShovelBroadcastChannel,
} from "../src/internal/broadcast-channel.js";
import {
	createOrderedDispatch,
	drainWebSocketMessageWork,
} from "../src/runtime.js";

describe("BroadcastChannel", () => {
	it("constructor sets name", () => {
		const ch = new ShovelBroadcastChannel("test");
		expect(ch.name).toBe("test");
		ch.close();
	});

	it("postMessage delivers to other channels with same name", async () => {
		const ch1 = new ShovelBroadcastChannel("events");
		const ch2 = new ShovelBroadcastChannel("events");

		const received = new Promise<MessageEvent>((resolve) => {
			ch2.addEventListener("message", (ev) => resolve(ev as MessageEvent));
		});

		ch1.postMessage("hello");

		const event = await received;
		expect(event.data).toBe("hello");

		ch1.close();
		ch2.close();
	});

	it("does NOT deliver to self", async () => {
		const ch = new ShovelBroadcastChannel("self-test");
		let selfReceived = false;

		ch.addEventListener("message", () => {
			selfReceived = true;
		});

		ch.postMessage("ping");

		// Wait for microtasks to flush
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(selfReceived).toBe(false);
		ch.close();
	});

	it("does NOT deliver to channels with different names", async () => {
		const ch1 = new ShovelBroadcastChannel("channel-a");
		const ch2 = new ShovelBroadcastChannel("channel-b");
		let received = false;

		ch2.addEventListener("message", () => {
			received = true;
		});

		ch1.postMessage("wrong channel");

		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(received).toBe(false);

		ch1.close();
		ch2.close();
	});

	it("close() stops delivery", async () => {
		const ch1 = new ShovelBroadcastChannel("close-test");
		const ch2 = new ShovelBroadcastChannel("close-test");
		let received = false;

		ch2.addEventListener("message", () => {
			received = true;
		});

		ch2.close();
		ch1.postMessage("after close");

		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(received).toBe(false);

		ch1.close();
	});

	it("postMessage throws after close", () => {
		const ch = new ShovelBroadcastChannel("throw-test");
		ch.close();

		expect(() => ch.postMessage("fail")).toThrow("BroadcastChannel is closed");
	});

	it("structured clone semantics — mutation after send does not affect receiver", async () => {
		const ch1 = new ShovelBroadcastChannel("clone-test");
		const ch2 = new ShovelBroadcastChannel("clone-test");

		const received = new Promise<MessageEvent>((resolve) => {
			ch2.addEventListener("message", (ev) => resolve(ev as MessageEvent));
		});

		const obj = {value: 1};
		ch1.postMessage(obj);
		obj.value = 999; // mutate after send

		const event = await received;
		expect(event.data.value).toBe(1); // should be original

		ch1.close();
		ch2.close();
	});

	it("delivers to multiple receivers", async () => {
		const sender = new ShovelBroadcastChannel("multi");
		const r1 = new ShovelBroadcastChannel("multi");
		const r2 = new ShovelBroadcastChannel("multi");
		const r3 = new ShovelBroadcastChannel("multi");

		const messages: string[] = [];
		const allReceived = Promise.all([
			new Promise<void>((resolve) => {
				r1.addEventListener("message", (ev) => {
					messages.push(`r1:${(ev as MessageEvent).data}`);
					resolve();
				});
			}),
			new Promise<void>((resolve) => {
				r2.addEventListener("message", (ev) => {
					messages.push(`r2:${(ev as MessageEvent).data}`);
					resolve();
				});
			}),
			new Promise<void>((resolve) => {
				r3.addEventListener("message", (ev) => {
					messages.push(`r3:${(ev as MessageEvent).data}`);
					resolve();
				});
			}),
		]);

		sender.postMessage("broadcast");
		await allReceived;

		expect(messages).toContain("r1:broadcast");
		expect(messages).toContain("r2:broadcast");
		expect(messages).toContain("r3:broadcast");
		expect(messages.length).toBe(3);

		sender.close();
		r1.close();
		r2.close();
		r3.close();
	});

	it("onmessage handler works", async () => {
		const ch1 = new ShovelBroadcastChannel("handler-test");
		const ch2 = new ShovelBroadcastChannel("handler-test");

		const received = new Promise<MessageEvent>((resolve) => {
			ch2.onmessage = (ev) => resolve(ev);
		});

		ch1.postMessage("via handler");

		const event = await received;
		expect(event.data).toBe("via handler");

		ch1.close();
		ch2.close();
	});

	it("postMessage throws on uncloneable data", () => {
		const ch = new ShovelBroadcastChannel("error-test");
		expect(() => ch.postMessage(() => {})).toThrow(
			expect.objectContaining({name: "DataCloneError"}),
		);
		ch.close();
	});
});

describe("BroadcastChannel relay", () => {
	afterEach(() => {
		// Reset relay after each test
		setBroadcastChannelRelay(null as any);
	});

	it("setBroadcastChannelRelay is called on postMessage", () => {
		const relayed: Array<{channel: string; data: unknown}> = [];
		setBroadcastChannelRelay((channel, data) => {
			relayed.push({channel, data});
		});

		const ch = new ShovelBroadcastChannel("relay-test");
		ch.postMessage("hello relay");
		ch.close();

		expect(relayed.length).toBe(1);
		expect(relayed[0].channel).toBe("relay-test");
		expect(relayed[0].data).toBe("hello relay");
	});

	it("deliverBroadcastMessage delivers to local channels without re-relay", async () => {
		const relayed: Array<{channel: string; data: unknown}> = [];
		setBroadcastChannelRelay((channel, data) => {
			relayed.push({channel, data});
		});

		const ch = new ShovelBroadcastChannel("deliver-test");
		const received = new Promise<MessageEvent>((resolve) => {
			ch.addEventListener("message", (ev) => resolve(ev as MessageEvent));
		});

		// Simulate incoming relay message
		deliverBroadcastMessage("deliver-test", "from another worker");

		const event = await received;
		expect(event.data).toBe("from another worker");

		// Should NOT have re-relayed
		expect(relayed.length).toBe(0);

		ch.close();
	});

	it("deliverBroadcastMessage is no-op for unknown channel", () => {
		// Should not throw
		deliverBroadcastMessage("nonexistent-channel", "test");
	});
});

describe("BroadcastChannel backend", () => {
	afterEach(() => {
		// Reset backend by setting a null-like value
		setBroadcastChannelBackend(null as any);
		// Also reset relay
		setBroadcastChannelRelay(null as any);
	});

	it("backend.publish is called instead of relay when backend is set", () => {
		const published: Array<{channel: string; data: unknown}> = [];
		const relayed: Array<{channel: string; data: unknown}> = [];

		const mockBackend: BroadcastChannelBackend = {
			publish(channelName, data) {
				published.push({channel: channelName, data});
			},
			subscribe() {
				return () => {};
			},
			async dispose() {},
		};

		setBroadcastChannelBackend(mockBackend);
		setBroadcastChannelRelay((channel, data) => {
			relayed.push({channel, data});
		});

		const ch = new ShovelBroadcastChannel("backend-test");
		ch.postMessage("via backend");
		ch.close();

		expect(published.length).toBe(1);
		expect(published[0].channel).toBe("backend-test");
		expect(published[0].data).toBe("via backend");
		// Relay should NOT be called when backend is set
		expect(relayed.length).toBe(0);
	});

	it("backend.subscribe is called on first instance for a channel", () => {
		const subscriptions: string[] = [];

		const mockBackend: BroadcastChannelBackend = {
			publish() {},
			subscribe(channelName) {
				subscriptions.push(channelName);
				return () => {};
			},
			async dispose() {},
		};

		setBroadcastChannelBackend(mockBackend);

		const ch1 = new ShovelBroadcastChannel("sub-test");
		const ch2 = new ShovelBroadcastChannel("sub-test");

		// Should only subscribe once per channel name. (Filtered: installing
		// the backend also syncs channels other tests left open — intended
		// behavior since module-scope channels must register on install.)
		const subTest = subscriptions.filter((n) => n === "sub-test");
		expect(subTest.length).toBe(1);

		ch1.close();
		ch2.close();
	});

	it("hasBroadcastChannelBackend reflects install state", () => {
		expect(hasBroadcastChannelBackend()).toBe(false);
		setBroadcastChannelBackend({
			publish() {},
			subscribe() {
				return () => {};
			},
			async dispose() {},
		});
		expect(hasBroadcastChannelBackend()).toBe(true);
	});

	it("installing a new backend re-registers channels that predate it", () => {
		// A channel created before ANY backend exists (module-scope pattern)
		// must be subscribed on the backend when it installs — otherwise it
		// never receives cross-isolate publishes.
		const early = new ShovelBroadcastChannel("pre-existing");
		const subscribed: string[] = [];
		setBroadcastChannelBackend({
			publish() {},
			subscribe(name) {
				subscribed.push(name);
				return () => {};
			},
			async dispose() {},
		});
		expect(subscribed).toContain("pre-existing");
		early.close();
	});

	it("swapping backends re-registers live channels on the new one", () => {
		const ch = new ShovelBroadcastChannel("swap-test");
		const first: string[] = [];
		const firstUnsub: string[] = [];
		setBroadcastChannelBackend({
			publish() {},
			subscribe(name) {
				first.push(name);
				return () => firstUnsub.push(name);
			},
			async dispose() {},
		});
		const second: string[] = [];
		setBroadcastChannelBackend({
			publish() {},
			subscribe(name) {
				second.push(name);
				return () => {};
			},
			async dispose() {},
		});
		// The old backend is unsubscribed and the new one re-subscribed, so a
		// channel registered under a null-id backend reaches the DO-id one.
		expect(firstUnsub).toContain("swap-test");
		expect(second).toContain("swap-test");
		ch.close();
	});

	it("backend unsubscribes when last instance for a channel closes", () => {
		let unsubscribed = false;

		const mockBackend: BroadcastChannelBackend = {
			publish() {},
			subscribe() {
				return () => {
					unsubscribed = true;
				};
			},
			async dispose() {},
		};

		setBroadcastChannelBackend(mockBackend);

		const ch1 = new ShovelBroadcastChannel("unsub-test");
		const ch2 = new ShovelBroadcastChannel("unsub-test");

		ch1.close();
		expect(unsubscribed).toBe(false); // Still one instance open

		ch2.close();
		expect(unsubscribed).toBe(true); // Last instance closed
	});
});

describe("BroadcastChannel during startup and shutdown", () => {
	afterEach(() => {
		setBroadcastChannelRelay(null as any);
		setBroadcastChannelBackend(null as any);
	});

	// On Node the message loop sets its relay after the app's module has run.
	// A Redis client that leaves and rejoins a channel at once can lose it.
	it("setting a relay leaves a backend's subscriptions alone", () => {
		const log: string[] = [];
		setBroadcastChannelBackend({
			publish() {},
			subscribe(name) {
				log.push(`subscribe ${name}`);
				return () => log.push(`unsubscribe ${name}`);
			},
			async dispose() {},
		});
		const channel = new ShovelBroadcastChannel("module-scope");
		setBroadcastChannelRelay(() => {});
		// Other test files leave channels open in this process
		expect(log.filter((line) => line.endsWith("module-scope"))).toEqual([
			"subscribe module-scope",
		]);
		channel.close();
	});

	it("draining waits for messages, and for those their listeners post", async () => {
		const names = ["first", "second"] as const;
		const [first, second] = names.map((name) => ({
			sender: new ShovelBroadcastChannel(name),
			receiver: new ShovelBroadcastChannel(name),
		}));
		const heard: string[] = [];
		first.receiver.onmessage = () => {
			heard.push("first");
			second.sender.postMessage(1);
		};
		second.receiver.onmessage = () => heard.push("second");
		first.sender.postMessage(1);
		await drainBroadcastMessages(1000);
		expect(heard).toEqual(["first", "second"]);
		for (const {sender, receiver} of [first, second]) {
			sender.close();
			receiver.close();
		}
	});

	it("draining gives up on channels that never stop", async () => {
		const a = new ShovelBroadcastChannel("echo");
		const b = new ShovelBroadcastChannel("echo");
		a.onmessage = () => a.postMessage(1);
		b.onmessage = () => b.postMessage(1);
		a.postMessage(1);
		await drainBroadcastMessages(20);
		a.close();
		b.close();
	});

	it("websocket work is done only once its messages have arrived", async () => {
		const a = new ShovelBroadcastChannel("presence");
		const b = new ShovelBroadcastChannel("presence");
		const heard: unknown[] = [];
		b.onmessage = ({data}) => heard.push(data);
		const dispatch = createOrderedDispatch();
		dispatch.enqueue("1", async () => a.postMessage("left"));
		await dispatch.drain();
		await drainWebSocketMessageWork(1000);
		expect(heard).toEqual(["left"]);
		a.close();
		b.close();
	});
});
