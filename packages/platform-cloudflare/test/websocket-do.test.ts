/**
 * Unit tests for ShovelWebSocketDO against a fake DurableObjectState.
 *
 * Miniflare can't evict a Durable Object on demand, so hibernation is
 * simulated here: a new DO instance over sockets whose attachments hold the
 * saved state is what workerd hands a woken DO. The fake socket enforces the
 * attachment size limit the way workerd does.
 */

import {ShovelBroadcastChannel} from "@b9g/platform/runtime";
import {afterEach, expect, mock, test} from "bun:test";

import {createFetchHandler, initializeRuntime} from "../src/runtime.js";

// The registration the DO finds through _getRegistration(). Memoized, so
// shared with any other test in this process that initializes the runtime.
const registration = await initializeRuntime(
	{lifecycle: {stage: "activate"}, caches: {}, directories: {}} as any,
);

// Only importable inside workerd
mock.module("cloudflare:workers", () => ({
	DurableObject: class {
		ctx: unknown;
		env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	},
}));

const {ShovelWebSocketDO} = await import("../src/websocket-do.js");

/** workerd's limit for serializeAttachment() */
const ATTACHMENT_LIMIT = 16384;

class FakeSocket {
	attachment: unknown;
	sent: unknown[];
	closed: {code: number; reason: string} | null;
	readyState: number;
	constructor(attachment?: unknown) {
		this.attachment = attachment;
		this.sent = [];
		this.closed = null;
		this.readyState = WebSocket.OPEN;
	}

	serializeAttachment(value: unknown): void {
		const size = JSON.stringify(value).length;
		if (size > ATTACHMENT_LIMIT) {
			throw new Error(`attachment was ${size} bytes`);
		}
		this.attachment = structuredClone(value);
	}

	deserializeAttachment(): unknown {
		return structuredClone(this.attachment);
	}

	send(data: unknown): void {
		this.sent.push(data);
	}

	close(code: number, reason: string): void {
		this.closed = {code, reason};
		this.readyState = WebSocket.CLOSING;
	}
}

function createDO(
	sockets: FakeSocket[] = [],
): InstanceType<typeof ShovelWebSocketDO> {
	const ctx = {
		id: {toString: () => "do-test"},
		getWebSockets: () => sockets,
		acceptWebSocket: (ws: FakeSocket) => {
			sockets.push(ws);
		},
		waitUntil: (_promise: Promise<unknown>) => {},
	};
	return new ShovelWebSocketDO(ctx as any, {});
}

/** Run the DO's upgrade: prepareUpgrade, then the forwarded fetch. */
async function upgrade(
	durableObject: InstanceType<typeof ShovelWebSocketDO>,
	data: unknown,
): Promise<FakeSocket> {
	const id = crypto.randomUUID();
	await durableObject.prepareUpgrade({id, url: "http://localhost/ws", data});
	const RealResponse = globalThis.Response;
	const RealPair = (globalThis as any).WebSocketPair;
	let server!: FakeSocket;
	(globalThis as any).WebSocketPair = function () {
		server = new FakeSocket();
		return {0: new FakeSocket(), 1: server};
	};
	// Bun's Response refuses status 101
	(globalThis as any).Response = class {
		status: number;
		constructor(_body: unknown, init: {status: number}) {
			this.status = init.status;
		}
	};
	try {
		const response = await durableObject.fetch(
			new Request("http://localhost/ws", {
				headers: {"x-shovel-conn-id": id, Upgrade: "websocket"},
			}),
		);
		expect(response.status).toBe(101);
	} finally {
		globalThis.Response = RealResponse;
		(globalThis as any).WebSocketPair = RealPair;
	}
	return server;
}

const listeners: Array<[string, (event: any) => unknown]> = [];

function listen(type: string, listener: (event: any) => unknown): void {
	registration.addEventListener(type, listener as EventListener);
	listeners.push([type, listener]);
}

afterEach(() => {
	for (const [type, listener] of listeners.splice(0)) {
		registration.removeEventListener(type, listener as EventListener);
	}
});

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("data too large for the attachment closes with 1011 before any event", async () => {
	const events: string[] = [];
	listen("websocketopen", () => events.push("open"));
	const durableObject = createDO();
	const server = await upgrade(durableObject, {blob: "x".repeat(20_000)});
	await tick(10);
	expect(server.closed).toEqual({
		code: 1011,
		reason: "Connection data too large",
	});
	expect(events).toEqual([]);
});

test("messages wait for an async websocketopen", async () => {
	const order: string[] = [];
	listen("websocketopen", async (event) => {
		await tick(20);
		event.source.subscribe("room:do-open");
		order.push("open");
	});
	listen("websocketmessage", (event) => {
		order.push(`message ${event.data}`);
	});
	const durableObject = createDO();
	const server = await upgrade(durableObject, {name: "ada"});
	await durableObject.webSocketMessage(server as any, "1");
	expect(order).toEqual(["open", "message 1"]);
	// Saved for hibernation
	expect((server.attachment as any).subscribedChannels).toEqual([
		"room:do-open",
	]);
	await durableObject.webSocketClose(server as any, 1000, "", true);
});

test("a woken DO rebuilds connections from their attachments", async () => {
	const socket = new FakeSocket({
		id: "conn-woken",
		url: "http://localhost/ws",
		data: {name: "grace"},
		subscribedChannels: ["room:woken"],
	});
	const seen: unknown[] = [];
	listen("websocketmessage", (event) => {
		seen.push(event.source.data);
		event.source.send(`echo ${event.data}`);
	});
	const durableObject = createDO([socket]);

	await durableObject.webSocketMessage(socket as any, "hi");
	expect(seen).toEqual([{name: "grace"}]);
	// The subscription is live again
	const publisher = new ShovelBroadcastChannel("room:woken");
	publisher.postMessage("published");
	await tick();
	expect(socket.sent).toEqual(["echo hi", "published"]);

	// A subscribe made outside any of the connection's events, here a timer,
	// is saved before the DO could hibernate
	const retained: any[] = [];
	listen("websocketmessage", (event) => retained.push(event.source));
	await durableObject.webSocketMessage(socket as any, "again");
	setTimeout(() => retained[0].subscribe("room:later"), 0);
	await tick(10);
	expect((socket.attachment as any).subscribedChannels).toEqual([
		"room:woken",
		"room:later",
	]);

	// And one that overflows the attachment closes the connection with 1011
	setTimeout(() => {
		for (let i = 0; i < 20; i++) {
			retained[0].subscribe(`room:${i}:${"c".repeat(1024)}`);
		}
	}, 0);
	await tick(10);
	expect(socket.closed).toEqual({
		code: 1011,
		reason: "Connection data too large",
	});
	await durableObject.webSocketClose(socket as any, 1011, "", true);
	publisher.close();
});

test("a client the app closed isn't heard, even after hibernation", async () => {
	const seen: unknown[] = [];
	listen("websocketmessage", (event) => {
		seen.push(event.data);
		if (event.data === "bad") event.source.close(1008, "banned");
	});
	const durableObject = createDO();
	const server = await upgrade(durableObject, {});
	await durableObject.webSocketMessage(server as any, "bad");
	await durableObject.webSocketMessage(server as any, "more");
	const woken = createDO([server]);
	await woken.webSocketMessage(server as any, "and more");
	expect(seen).toEqual(["bad"]);
	await woken.webSocketClose(server as any, 1008, "banned", true);
});

test("waking again in the same isolate leaves no listeners behind", async () => {
	const socket = new FakeSocket({
		id: "conn-again",
		url: "http://localhost/ws",
		data: null,
		subscribedChannels: ["room:again"],
	});
	let durableObject!: ReturnType<typeof createDO>;
	for (let i = 0; i < 3; i++) {
		durableObject = createDO([socket]);
		await durableObject.webSocketMessage(socket as any, "wake");
	}
	const publisher = new ShovelBroadcastChannel("room:again");
	publisher.postMessage("once");
	await tick();
	expect(socket.sent).toEqual(["once"]);
	await durableObject.webSocketClose(socket as any, 1000, "", true);
	publisher.close();
});

test("a prepareUpgrade RPC that throws becomes a response", async () => {
	listen("fetch", (event) => event.upgradeWebSocket());
	const handler = createFetchHandler(registration);
	const env = {
		SHOVEL_WS: {
			idFromName: () => "id",
			get: () => ({
				prepareUpgrade: async () => {
					throw new Error("Durable Object unavailable");
				},
			}),
		},
	};
	const response = await handler(
		new Request("http://localhost/ws", {headers: {Upgrade: "websocket"}}),
		env,
		{waitUntil() {}, passThroughOnException() {}},
	);
	expect(response.status).toBe(500);
	await response.text();
});
