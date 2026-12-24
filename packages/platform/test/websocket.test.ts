import {Unauthorized} from "@b9g/http-errors";
import {beforeEach, describe, expect, test} from "bun:test";

import {
	createOrderedDispatch,
	dispatchFetchEvent,
	dispatchWebSocketClose,
	dispatchWebSocketMessage,
	dispatchWebSocketOpen,
	errorToResponse,
	isWebSocketUpgradeRequest,
	kGetConnectionState,
	kGetUpgradeResult,
	runLifecycle,
	ServiceWorkerGlobals,
	ShovelBroadcastChannel,
	ShovelServiceWorkerRegistration,
	ShovelWebSocketConnection,
} from "../src/runtime.js";
import type {WebSocketRelay} from "../src/runtime.js";

/**
 * Mock relay that records send/close invocations. One relay instance per test
 * to keep things hermetic.
 */
function createMockRelay(): {
	relay: WebSocketRelay;
	sends: Array<{id: string; data: string | ArrayBuffer}>;
	closes: Array<{id: string; code?: number; reason?: string}>;
} {
	const sends: Array<{id: string; data: string | ArrayBuffer}> = [];
	const closes: Array<{id: string; code?: number; reason?: string}> = [];
	const relay: WebSocketRelay = {
		send(id, data) {
			sends.push({id, data});
		},
		close(id, code, reason) {
			closes.push({id, code, reason});
		},
	};
	return {relay, sends, closes};
}

// Reset global event listeners between tests — ServiceWorkerGlobals installs
// itself on globalThis and holds onto listeners across tests otherwise.
beforeEach(() => {
	// Remove any leftover fetch / websocket listeners
	for (const type of [
		"fetch",
		"websocketopen",
		"websocketmessage",
		"websocketclose",
	] as const) {
		const handlers = (globalThis as any)[`__shovelTestHandlers_${type}`] as
			EventListener[] | undefined;
		if (handlers) {
			for (const h of handlers) {
				(globalThis as any).removeEventListener(type, h);
			}
		}
		(globalThis as any)[`__shovelTestHandlers_${type}`] = [];
	}
});

function addShovelListener(
	type: "fetch" | "websocketopen" | "websocketmessage" | "websocketclose",
	handler: EventListener,
): void {
	(globalThis as any).addEventListener(type, handler);
	(
		(globalThis as any)[`__shovelTestHandlers_${type}`] as EventListener[]
	).push(handler);
}

async function setupScope(): Promise<ShovelServiceWorkerRegistration> {
	const registration = new ShovelServiceWorkerRegistration();
	const scope = new ServiceWorkerGlobals({
		registration,
		directories: {open: async (name: string) => ({name}) as any} as any,
		loggers: {get: () => console as any},
		caches: {
			async open() {
				return {} as any;
			},
			async has() {
				return false;
			},
			async delete() {
				return false;
			},
			async keys() {
				return [];
			},
			async match() {
				return undefined;
			},
		} as any,
	});
	scope.install();
	await runLifecycle(registration);
	return registration;
}

const upgradeRequest = () =>
	new Request("http://localhost/ws", {
		headers: {Upgrade: "websocket", Connection: "Upgrade"},
	});

/** Dispatch an upgrade request and return the accepted connection. */
async function accept(
	registration: ShovelServiceWorkerRegistration,
	relay: WebSocketRelay,
): Promise<ShovelWebSocketConnection> {
	const {event, response} = await dispatchFetchEvent(
		registration,
		upgradeRequest(),
		{wsRelay: relay},
	);
	expect(response).toBeNull();
	const conn = event[kGetUpgradeResult]();
	expect(conn).not.toBeNull();
	return conn!;
}

test("upgradeWebSocket accepts with a connection that has a UUID id", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	let returned: unknown = "unset";
	addShovelListener("fetch", (event: any) => {
		returned = event.upgradeWebSocket();
	});

	const conn = await accept(registration, relay);
	expect(returned).toBeUndefined();
	expect(conn.id).toMatch(/[0-9a-f-]{36}/);
	expect(conn.data).toBeUndefined();
});

test("upgradeWebSocket answers a request that isn't a handshake with 426", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket({data: {userId: "alice"}});
	});

	for (const request of [
		new Request("http://localhost/ws"),
		// Not a GET
		new Request("http://localhost/ws", {
			method: "POST",
			headers: {Upgrade: "websocket"},
			body: "x",
		}),
	]) {
		const {event, response} = await dispatchFetchEvent(registration, request, {
			wsRelay: relay,
		});
		expect(response!.status).toBe(426);
		expect(response!.headers.get("upgrade")).toBe("websocket");
		expect(event[kGetUpgradeResult]()).toBeNull();
	}
});

test("isWebSocketUpgradeRequest tokenises the Upgrade header and requires GET", () => {
	const req = (upgrade: string | null, method = "GET") =>
		new Request("http://localhost/ws", {
			method,
			headers: upgrade === null ? {} : {Upgrade: upgrade},
		});
	expect(isWebSocketUpgradeRequest(req("websocket"))).toBe(true);
	expect(isWebSocketUpgradeRequest(req("WebSocket"))).toBe(true);
	expect(isWebSocketUpgradeRequest(req("h2c, WebSocket"))).toBe(true);
	expect(isWebSocketUpgradeRequest(req(" websocket ,foo"))).toBe(true);
	expect(isWebSocketUpgradeRequest(req("websocketx"))).toBe(false);
	expect(isWebSocketUpgradeRequest(req("h2c"))).toBe(false);
	expect(isWebSocketUpgradeRequest(req(null))).toBe(false);
	expect(isWebSocketUpgradeRequest(req("websocket", "HEAD"))).toBe(false);
});

describe("upgradeWebSocket checks Origin", () => {
	const cases: Array<[
		name: string,
		url: string,
		origin: string | null,
		allowed: any,
		ok: boolean,
	]> = [
		["no Origin header", "http://a.test/ws", null, undefined, true],
		["same origin", "http://a.test:80/ws", "http://a.test", undefined, true],
		[
			"same origin with a port",
			"http://a.test:81/",
			"http://a.test:81",
			undefined,
			true,
		],
		[
			"https page behind a TLS proxy",
			"http://a.test/",
			"https://a.test",
			undefined,
			true,
		],
		[
			"http page to an https server",
			"https://a.test/",
			"http://a.test",
			undefined,
			false,
		],
		["another site", "http://a.test/", "https://evil.test", undefined, false],
		["a subdomain", "http://a.test/", "http://b.a.test", undefined, false],
		["another port", "http://a.test:81/", "http://a.test:82", undefined, false],
		["an opaque origin", "http://a.test/", "null", undefined, false],
		[
			"a malformed origin",
			"http://a.test/",
			"http://a.test, http://evil.test",
			undefined,
			false,
		],
		[
			"a listed string",
			"http://a.test/",
			"https://b.test",
			"https://b.test",
			true,
		],
		[
			"a listed array entry",
			"http://a.test/",
			"https://b.test",
			["https://c.test", "https://b.test"],
			true,
		],
		[
			"same origin when others are listed",
			"http://a.test/",
			"http://a.test",
			["https://b.test"],
			true,
		],
		[
			"an unlisted origin",
			"http://a.test/",
			"https://evil.test",
			["https://b.test"],
			false,
		],
		[
			"a prefix of a listed string",
			"http://a.test/",
			"https://b.tes",
			"https://b.test",
			false,
		],
		[
			"another custom-scheme origin",
			"http://a.test/",
			"x-app://evil",
			["x-app://mine"],
			false,
		],
		["any origin", "http://a.test/", "https://evil.test", "*", true],
	];
	test.each(cases)("%s", async (_name, url, origin, allowed, ok) => {
		const registration = await setupScope();
		const {relay} = createMockRelay();
		addShovelListener("fetch", (event: any) => {
			event.upgradeWebSocket(Promise.resolve({origin: allowed}));
		});
		const headers: Record<string, string> = {Upgrade: "websocket"};
		if (origin !== null) headers.Origin = origin;
		const {event, response} = await dispatchFetchEvent(
			registration,
			new Request(url, {headers}),
			{wsRelay: relay},
		);
		if (ok) {
			expect(response).toBeNull();
			expect(event[kGetUpgradeResult]()).not.toBeNull();
		} else {
			expect(response!.status).toBe(403);
			expect(event[kGetUpgradeResult]()).toBeNull();
		}
	});
});

test("upgradeWebSocket can't follow respondWith, or be called twice", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	const errors: string[] = [];
	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket();
		try {
			event.upgradeWebSocket();
		} catch (err) {
			errors.push((err as Error).message);
		}
		try {
			event.respondWith(new Response("too late"));
		} catch (err) {
			errors.push((err as Error).message);
		}
	});

	await accept(registration, relay);
	expect(errors).toHaveLength(2);
});

test("upgradeWebSocket stores a copy of data on the connection", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	const data = {userId: "alice", roles: ["admin"]};
	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket({data});
	});

	const conn = await accept(registration, relay);
	expect(conn.data).toEqual(data);
	expect(conn.data).not.toBe(data);
	expect(conn[kGetConnectionState]().data).toEqual(data);
});

test("upgradeWebSocket fails when data can't be cloned", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket({data: {send() {}}});
	});

	expect(
		dispatchFetchEvent(registration, upgradeRequest(), {wsRelay: relay}),
	).rejects.toThrow();
});

test("upgradeWebSocket accepts after async work", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(
			(async () => {
				await new Promise((r) => setTimeout(r, 5));
				return {data: {userId: "bob"}};
			})(),
		);
	});

	const conn = await accept(registration, relay);
	expect(conn.data).toEqual({userId: "bob"});
});

test("upgradeWebSocket rejects with a Response", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(
			(async () => new Response("Unauthorized", {status: 401}))(),
		);
	});

	const {event, response} = await dispatchFetchEvent(
		registration,
		upgradeRequest(),
		{wsRelay: relay},
	);
	expect(response!.status).toBe(401);
	expect(event[kGetUpgradeResult]()).toBeNull();
});

test("upgradeWebSocket rejects with a plain Response", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(new Response("Forbidden", {status: 403}));
	});

	const {event, response} = await dispatchFetchEvent(
		registration,
		upgradeRequest(),
		{wsRelay: relay},
	);
	expect(response!.status).toBe(403);
	expect(event[kGetUpgradeResult]()).toBeNull();
});

test("upgradeWebSocket accepts a promise of undefined", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(Promise.resolve(undefined));
	});

	const conn = await accept(registration, relay);
	expect(conn.data).toBeUndefined();
});

test("upgradeWebSocket treats a value other than undefined, an object or a Response as an error", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	let value: unknown;
	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(value);
	});

	for (value of [null, false, "yes", 1, Promise.resolve(null)]) {
		let caught: unknown = null;
		try {
			await dispatchFetchEvent(registration, upgradeRequest(), {
				wsRelay: relay,
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect(String(caught)).toContain("upgradeWebSocket() accepts");
		// Adapters turn it into a 500
		expect(errorToResponse(caught).status).toBe(500);
	}
});

test("a thrown HTTPError keeps its status through errorToResponse", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(Promise.reject(new Unauthorized("bad token")));
	});

	let caught: unknown = null;
	try {
		await dispatchFetchEvent(registration, upgradeRequest(), {wsRelay: relay});
	} catch (err) {
		caught = err;
	}
	expect(errorToResponse(caught).status).toBe(401);
});

test("a rejected upgradeWebSocket promise propagates its error", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(Promise.reject(new Error("auth backend down")));
	});

	expect(
		dispatchFetchEvent(registration, upgradeRequest(), {wsRelay: relay}),
	).rejects.toThrow("auth backend down");
});

test("dispatchFetchEvent propagates errors from a rejected respondWith promise", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.respondWith(Promise.reject(new Error("handler boom")));
	});

	const request = new Request("http://localhost/some-path");
	let caught: Error | null = null;
	try {
		await dispatchFetchEvent(registration, request, {wsRelay: relay});
	} catch (err) {
		caught = err as Error;
	}
	expect(caught).not.toBeNull();
	expect(caught!.message).toBe("handler boom");
});

test("event.cookieStore changes during upgrade are visible to adapters", async () => {
	// Adapter contract: Set-Cookie values from a fetch handler that upgrades
	// are exposed via `event.cookieStore.getSetCookieHeaders()` so adapters
	// can attach them to the 101 handshake.
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.cookieStore.set({name: "session", value: "abc123", path: "/"});
		event.upgradeWebSocket();
	});

	const {event} = await dispatchFetchEvent(registration, upgradeRequest(), {
		wsRelay: relay,
	});
	expect(event.cookieStore.hasChanges()).toBe(true);
	const headers = event.cookieStore.getSetCookieHeaders();
	expect(headers.some((h) => h.startsWith("session=abc123"))).toBe(true);
});

test("websocketopen fires with source, and can send and subscribe", async () => {
	const registration = await setupScope();
	const {relay, sends} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket({data: {userId: "alice"}});
	});
	addShovelListener("websocketopen", (event: any) => {
		event.source.subscribe(`user:${event.source.data.userId}`);
		event.source.send("welcome");
	});

	const conn = await accept(registration, relay);
	await dispatchWebSocketOpen(registration, conn);
	new ShovelBroadcastChannel("user:alice").postMessage("hi alice");
	await new Promise((r) => setTimeout(r, 0));

	expect(sends).toEqual([
		{id: conn.id, data: "welcome"},
		{id: conn.id, data: "hi alice"},
	]);
	conn._releaseSubscriptions();
});

test("websocketmessage event fires with source and data", async () => {
	const registration = await setupScope();
	const {relay, sends} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket();
	});
	addShovelListener("websocketmessage", (event: any) => {
		event.source.send(`echo: ${event.data}`);
	});

	const conn = await accept(registration, relay);
	await dispatchWebSocketMessage(registration, conn, "hello");
	expect(sends).toEqual([{id: conn.id, data: "echo: hello"}]);
});

test("websocketclose fires with source + close details and releases subscriptions", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket({data: {userId: "alice"}});
	});
	addShovelListener("websocketopen", (event: any) => {
		event.source.subscribe("room:lobby");
	});

	let closeSeen: {
		source: ShovelWebSocketConnection;
		code: number;
		reason: string;
		wasClean: boolean;
	} | null = null;
	addShovelListener("websocketclose", (event: any) => {
		closeSeen = {
			source: event.source,
			code: event.code,
			reason: event.reason,
			wasClean: event.wasClean,
		};
	});

	const conn = await accept(registration, relay);
	await dispatchWebSocketOpen(registration, conn);
	await dispatchWebSocketClose(registration, conn, 1000, "done", true);

	expect(closeSeen).not.toBeNull();
	expect(closeSeen!.source).toBe(conn);
	expect(closeSeen!.source.data).toEqual({userId: "alice"});
	expect(closeSeen!.code).toBe(1000);
	expect(closeSeen!.wasClean).toBe(true);

	// After release, state should show no subscribed channels
	expect(conn[kGetConnectionState]().subscribedChannels).toEqual([]);
});

test("unsubscribe stops BC forwarding", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cunsub",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:lobby");
	conn.unsubscribe("room:lobby");

	const publisher = new ShovelBroadcastChannel("room:lobby");
	publisher.postMessage("nobody should see this");
	await new Promise((r) => setTimeout(r, 0));

	expect(sends).toEqual([]);
});

test("connection state round-trips data and subscribed channels for hibernation", async () => {
	const {relay} = createMockRelay();
	const conn1 = new ShovelWebSocketConnection({
		id: "conn-1",
		url: "http://localhost/ws",
		relay,
		data: {userId: "alice"},
	});
	conn1.subscribe("room:lobby");
	conn1.subscribe("user:alice");

	const state = conn1[kGetConnectionState]();
	expect(state.id).toBe("conn-1");
	expect(state.data).toEqual({userId: "alice"});
	expect(state.subscribedChannels.sort()).toEqual(["room:lobby", "user:alice"]);
	conn1._releaseSubscriptions();

	// Simulate rehydration: construct a fresh connection with the stored state
	const {relay: relay2, sends} = createMockRelay();
	const conn2 = new ShovelWebSocketConnection({...state, relay: relay2});
	expect(conn2.data).toEqual({userId: "alice"});

	const publisher = new ShovelBroadcastChannel("room:lobby");
	publisher.postMessage("still listening");
	await new Promise((r) => setTimeout(r, 0));
	expect(sends).toEqual([{id: "conn-1", data: "still listening"}]);
	conn2._releaseSubscriptions();
});

test("send/close become no-ops after close", async () => {
	const {relay, sends, closes} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "c1",
		url: "http://localhost/ws",
		relay,
	});
	conn.close(1000, "bye");
	conn.close(1001, "ignored");
	conn.send("should not arrive");
	expect(sends).toEqual([]);
	expect(closes).toEqual([{id: "c1", code: 1000, reason: "bye"}]);
});

test("retained connection is inert after dispatchWebSocketClose", async () => {
	// A reference kept from websocketopen must not send, or recreate
	// subscriptions on a dead connection
	const registration = await setupScope();
	const {relay, sends} = createMockRelay();

	let retained: ShovelWebSocketConnection | null =
		null as unknown as ShovelWebSocketConnection | null;
	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket();
	});
	addShovelListener("websocketopen", (event: any) => {
		retained = event.source;
	});

	const conn = await accept(registration, relay);
	await dispatchWebSocketOpen(registration, conn);
	await dispatchWebSocketClose(registration, conn, 1000, "done", true);

	expect(retained).toBe(conn);
	retained!.send("phantom");
	retained!.subscribe("phantom-channel");

	const publisher = new ShovelBroadcastChannel("phantom-channel");
	publisher.postMessage("should-not-deliver");
	await new Promise((r) => setTimeout(r, 0));

	expect(sends).toEqual([]);
	expect(retained![kGetConnectionState]().subscribedChannels).toEqual([]);
});

// ─── Regression tests ─────────────────────────────────────────────────────

test("subscribe is idempotent — duplicate subscribe is a no-op", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cdup",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:lobby");
	conn.subscribe("room:lobby"); // no-op
	conn.subscribe("room:lobby"); // no-op

	const publisher = new ShovelBroadcastChannel("room:lobby");
	publisher.postMessage("hi");
	await new Promise((r) => setTimeout(r, 0));

	// Exactly ONE forwarded message, not three
	expect(sends).toEqual([{id: "cdup", data: "hi"}]);
	conn._releaseSubscriptions();
});

test("unsubscribe from non-subscribed channel is a no-op", async () => {
	const {relay} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cnone",
		url: "http://localhost/ws",
		relay,
	});
	// Should not throw
	conn.unsubscribe("nowhere");
	conn.unsubscribe("also-nowhere");
	expect(conn[kGetConnectionState]().subscribedChannels).toEqual([]);
});

test("multi-channel subscription: messages route to correct channels", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cmulti",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:lobby");
	conn.subscribe("user:alice");

	const lobbyPub = new ShovelBroadcastChannel("room:lobby");
	const alicePub = new ShovelBroadcastChannel("user:alice");
	const otherPub = new ShovelBroadcastChannel("unrelated");

	lobbyPub.postMessage("lobby-message");
	alicePub.postMessage("alice-message");
	otherPub.postMessage("should-not-arrive");
	await new Promise((r) => setTimeout(r, 0));

	// Order within BC dispatch is microtask-queued; sort to compare
	const received = sends.map((s) => s.data).sort();
	expect(received).toEqual(["alice-message", "lobby-message"]);
	conn._releaseSubscriptions();
});

test("unsubscribe stops delivery while other channels keep working", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "c-partial",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:a");
	conn.subscribe("room:b");
	conn.unsubscribe("room:a");

	new ShovelBroadcastChannel("room:a").postMessage("dropped");
	new ShovelBroadcastChannel("room:b").postMessage("delivered");
	await new Promise((r) => setTimeout(r, 0));

	expect(sends).toEqual([{id: "c-partial", data: "delivered"}]);
	conn._releaseSubscriptions();
});

test("other BC messages are sent as JSON, typed arrays as binary", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cwire",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:typed");
	const pub = new ShovelBroadcastChannel("room:typed");
	pub.postMessage({type: "object", nested: {value: 42}});
	pub.postMessage([1, 2, 3]);
	pub.postMessage(null);
	pub.postMessage(new Uint8Array([1, 2]));
	pub.postMessage("valid string");
	await new Promise((r) => setTimeout(r, 0));

	expect(sends.map((s) => s.data)).toEqual([
		'{"type":"object","nested":{"value":42}}',
		"[1,2,3]",
		"null",
		new Uint8Array([1, 2]).buffer,
		"valid string",
	]);
	conn._releaseSubscriptions();
});

test("ArrayBuffer BC messages forward as binary frames", async () => {
	const {relay, sends} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cbin",
		url: "http://localhost/ws",
		relay,
	});
	conn.subscribe("room:bin");
	const pub = new ShovelBroadcastChannel("room:bin");
	const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer;
	pub.postMessage(payload);
	await new Promise((r) => setTimeout(r, 0));

	expect(sends.length).toBe(1);
	expect(sends[0].id).toBe("cbin");
	expect(sends[0].data).toBeInstanceOf(ArrayBuffer);
	expect(new Uint8Array(sends[0].data as ArrayBuffer)).toEqual(
		new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
	);
	conn._releaseSubscriptions();
});

test("hibernation rehydration preserves all subscribed channels", async () => {
	const channels = [
		"room:a",
		"room:b",
		"room:c",
		`user:${crypto.randomUUID()}`,
	];
	const {relay} = createMockRelay();
	const original = new ShovelWebSocketConnection({
		id: "chy",
		url: "http://localhost/ws",
		relay,
	});
	for (const c of channels) original.subscribe(c);

	// Simulate attachment serialization → deserialization
	const state = original[kGetConnectionState]();
	expect(state.subscribedChannels.sort()).toEqual([...channels].sort());

	// Release original so it doesn't double-receive
	original._releaseSubscriptions();

	// Construct the rehydrated peer with the same state
	const {relay: relay2, sends} = createMockRelay();
	const rehydrated = new ShovelWebSocketConnection({
		id: state.id,
		url: state.url,
		relay: relay2,
		subscribedChannels: state.subscribedChannels,
	});

	// All channels should still deliver
	for (const c of channels) {
		new ShovelBroadcastChannel(c).postMessage(`from-${c}`);
	}
	await new Promise((r) => setTimeout(r, 0));

	const delivered = sends.map((s) => s.data).sort();
	expect(delivered).toEqual(channels.map((c) => `from-${c}`).sort());

	rehydrated._releaseSubscriptions();
});

test("close event dispatches once even if close() called multiple times", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	let closeCount = 0;
	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket();
	});
	addShovelListener("websocketclose", () => {
		closeCount++;
	});

	const request = new Request("http://localhost/ws", {
		headers: {Upgrade: "websocket"},
	});
	const {event} = await dispatchFetchEvent(registration, request, {
		wsRelay: relay,
	});
	const conn = event[kGetUpgradeResult]()!;

	await dispatchWebSocketClose(registration, conn, 1000, "bye", true);
	// Redundant close dispatches wouldn't happen from an adapter, but verify
	// the runtime's guard-based state model handles it gracefully.
	conn.close(1001, "ignored"); // no-op after already-closed
	expect(closeCount).toBe(1);
});

test("concurrent connections each get independent subscription state", async () => {
	const {relay: relayA, sends: sendsA} = createMockRelay();
	const {relay: relayB, sends: sendsB} = createMockRelay();
	const connA = new ShovelWebSocketConnection({
		id: "a",
		url: "http://localhost/ws",
		relay: relayA,
	});
	const connB = new ShovelWebSocketConnection({
		id: "b",
		url: "http://localhost/ws",
		relay: relayB,
	});

	connA.subscribe("room:shared");
	connB.subscribe("room:shared");
	connA.subscribe("room:only-a");
	connB.subscribe("room:only-b");

	new ShovelBroadcastChannel("room:shared").postMessage("broadcast");
	new ShovelBroadcastChannel("room:only-a").postMessage("a-only");
	new ShovelBroadcastChannel("room:only-b").postMessage("b-only");
	await new Promise((r) => setTimeout(r, 0));

	expect(sendsA.map((s) => s.data).sort()).toEqual(["a-only", "broadcast"]);
	expect(sendsB.map((s) => s.data).sort()).toEqual(["b-only", "broadcast"]);

	connA._releaseSubscriptions();
	connB._releaseSubscriptions();
});

test("subscribe/unsubscribe after close is ignored", async () => {
	const {relay} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "clate",
		url: "http://localhost/ws",
		relay,
	});
	conn.close();
	conn.subscribe("after-close"); // should no-op (not subscribe)
	conn.unsubscribe("after-close");
	expect(conn[kGetConnectionState]().subscribedChannels).toEqual([]);
});

test("URL is exposed via connection state for hibernation inspection", async () => {
	const {relay} = createMockRelay();
	const url = "http://api.example.com/ws?token=abc";
	const conn = new ShovelWebSocketConnection({id: "curl", url, relay});
	expect(conn.url).toBe(url);
	expect(conn[kGetConnectionState]().url).toBe(url);
});

test("websocketmessage waitUntil does not head-of-line block later frames", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	const order: string[] = [];
	let releaseSlow!: () => void;
	const slow = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});

	addShovelListener("websocketmessage", (event: any) => {
		order.push(`handle:${event.data}`);
		// The first frame kicks off slow background work via waitUntil.
		if (event.data === "1") {
			event.waitUntil(
				slow.then(() => {
					order.push("waitUntil:1");
				}),
			);
		}
	});

	const conn = new ShovelWebSocketConnection({
		id: "c1",
		url: "http://x/ws",
		relay,
	});

	// Route background promises to a platform hook, mirroring ctx.waitUntil.
	const platformPromises: Array<Promise<unknown>> = [];
	const platformWaitUntil = (p: Promise<unknown>) => {
		platformPromises.push(p);
	};

	// Deliver two frames in order, as an adapter's per-connection chain would.
	await dispatchWebSocketMessage(registration, conn, "1", platformWaitUntil);
	await dispatchWebSocketMessage(registration, conn, "2", platformWaitUntil);

	// Frame 2 was handled even though frame 1's waitUntil is still pending —
	// i.e. the slow background task did not block the next frame.
	expect(order).toEqual(["handle:1", "handle:2"]);
	// The background promise was handed to the platform for lifetime.
	expect(platformPromises.length).toBe(1);

	// Once the slow work completes it still runs; it just didn't block delivery.
	releaseSlow();
	await Promise.all(platformPromises);
	expect(order).toEqual(["handle:1", "handle:2", "waitUntil:1"]);
});

// ─── close() validation ────────────────────────────────────────────────────

test("close() rejects codes an endpoint can't send, and leaves the connection open", async () => {
	const {relay, sends, closes} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "cbad",
		url: "http://localhost/ws",
		relay,
	});
	for (const code of [
		0,
		999,
		1004,
		1005,
		1006,
		1015,
		1016,
		2000,
		2999,
		5000,
		1000.5,
	]) {
		let caught: unknown = null;
		try {
			conn.close(code);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(DOMException);
		expect((caught as DOMException).name).toBe("InvalidAccessError");
	}
	expect(closes).toEqual([]);
	// Still open
	conn.send("still here");
	expect(sends).toEqual([{id: "cbad", data: "still here"}]);
	conn.close(4000, "done");
	expect(closes).toEqual([{id: "cbad", code: 4000, reason: "done"}]);
});

test("close() accepts the codes a server sends", () => {
	for (const code of [
		1000,
		1001,
		1002,
		1003,
		1007,
		1008,
		1011,
		1014,
		3000,
		4999,
	]) {
		const {relay, closes} = createMockRelay();
		const conn = new ShovelWebSocketConnection({
			id: `c${code}`,
			url: "http://localhost/ws",
			relay,
		});
		conn.close(code);
		expect(closes).toEqual([{id: `c${code}`, code, reason: undefined}]);
	}
});

test("close() rejects a reason over 123 bytes of UTF-8", () => {
	const {relay, closes} = createMockRelay();
	const conn = new ShovelWebSocketConnection({
		id: "creason",
		url: "http://localhost/ws",
		relay,
	});
	// 62 two-byte characters: 124 bytes, though only 62 UTF-16 units
	let caught: unknown = null;
	try {
		conn.close(1000, "é".repeat(62));
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(DOMException);
	expect((caught as DOMException).name).toBe("SyntaxError");
	expect(closes).toEqual([]);
	conn.close(1000, "x".repeat(123));
	expect(closes).toEqual([
		{id: "creason", code: 1000, reason: "x".repeat(123)},
	]);
});

test("a close() the relay refuses doesn't mark the connection closed", () => {
	const sends: unknown[] = [];
	let refuse = true;
	const conn = new ShovelWebSocketConnection({
		id: "crefuse",
		url: "http://localhost/ws",
		relay: {
			send(_id, data) {
				sends.push(data);
			},
			close() {
				if (refuse) throw new Error("socket refused");
			},
		},
	});
	expect(() => conn.close(1000)).toThrow("socket refused");
	conn.send("after");
	expect(sends).toEqual(["after"]);
	refuse = false;
	conn.close(1000);
	conn.send("dropped");
	expect(sends).toEqual(["after"]);
});

// ─── State-change hook ─────────────────────────────────────────────────────

test("onStateChange reports subscription changes, not no-ops", () => {
	const {relay} = createMockRelay();
	let changes = 0;
	const conn = new ShovelWebSocketConnection({
		id: "chook",
		url: "http://localhost/ws",
		relay,
		onStateChange: () => changes++,
	});
	conn.subscribe("a");
	conn.subscribe("a");
	conn.unsubscribe("b");
	expect(changes).toBe(1);
	conn.unsubscribe("a");
	expect(changes).toBe(2);
	conn.close();
	conn.subscribe("c");
	expect(changes).toBe(2);
	conn._releaseSubscriptions();
});

// ─── Extension promises ────────────────────────────────────────────────────

async function captureUnhandled(fn: () => Promise<void>): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await fn();
		await new Promise((r) => setTimeout(r, 20));
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	return unhandled;
}

test("a rejected waitUntil() in websocketopen or websocketmessage is handled", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();
	addShovelListener("websocketopen", (event: any) => {
		event.waitUntil(Promise.reject(new Error("open background failed")));
	});
	addShovelListener("websocketmessage", (event: any) => {
		event.waitUntil(Promise.reject(new Error("message background failed")));
	});
	const conn = new ShovelWebSocketConnection({
		id: "creject",
		url: "http://localhost/ws",
		relay,
	});

	const unhandled = await captureUnhandled(async () => {
		await dispatchWebSocketOpen(registration, conn);
		await dispatchWebSocketMessage(registration, conn, "hi");
	});
	expect(unhandled).toEqual([]);
});

test("messages wait for an async websocketopen, including its waitUntil()", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();
	const order: string[] = [];
	addShovelListener(
		"websocketopen",
		(async (event: any) => {
			event.waitUntil(
				new Promise((r) => setTimeout(r, 30)).then(() => {
					order.push("open waitUntil");
				}),
			);
			await new Promise((r) => setTimeout(r, 10));
			event.source.subscribe("room:async-open");
			order.push("open");
		}) as any,
	);
	addShovelListener("websocketmessage", (event: any) => {
		order.push(`message ${event.data}`);
	});
	const conn = new ShovelWebSocketConnection({
		id: "casync",
		url: "http://localhost/ws",
		relay,
	});

	const {enqueue, drain} = createOrderedDispatch();
	enqueue(conn.id, () => dispatchWebSocketOpen(registration, conn));
	enqueue(conn.id, () => dispatchWebSocketMessage(registration, conn, "1"));
	enqueue(conn.id, () => dispatchWebSocketMessage(registration, conn, "2"));
	await drain();
	expect(order).toEqual(["open", "open waitUntil", "message 1", "message 2"]);
	expect(conn[kGetConnectionState]().subscribedChannels).toEqual([
		"room:async-open",
	]);
	conn._releaseSubscriptions();
});

test("a rejected websocketopen doesn't hold up messages", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();
	const order: string[] = [];
	addShovelListener(
		"websocketopen",
		(async () => {
			await new Promise((r) => setTimeout(r, 10));
			throw new Error("open failed");
		}) as any,
	);
	addShovelListener("websocketopen", (event: any) => {
		event.waitUntil(Promise.reject(new Error("open waitUntil failed")));
	});
	addShovelListener("websocketmessage", (event: any) => {
		order.push(`message ${event.data}`);
	});
	const conn = new ShovelWebSocketConnection({
		id: "copenfail",
		url: "http://localhost/ws",
		relay,
	});

	const unhandled = await captureUnhandled(async () => {
		const {enqueue, drain} = createOrderedDispatch();
		enqueue(conn.id, () => dispatchWebSocketOpen(registration, conn));
		enqueue(conn.id, () => dispatchWebSocketMessage(registration, conn, "1"));
		await drain();
	});
	expect(order).toEqual(["message 1"]);
	expect(unhandled).toEqual([]);
});

describe("A listener that throws", () => {
	test("doesn't escape from a websocket event", async () => {
		const registration = await setupScope();
		const {relay, sends} = createMockRelay();
		addShovelListener("fetch", (event: any) => event.upgradeWebSocket());
		for (const type of ["websocketopen", "websocketclose"] as const) {
			addShovelListener(type, () => {
				throw new Error(type);
			});
		}
		addShovelListener("websocketmessage", (event: any) => {
			event.source.send(JSON.parse(event.data).text);
		});
		const conn = await accept(registration, relay);
		await dispatchWebSocketOpen(registration, conn);
		await dispatchWebSocketMessage(registration, conn, "not json");
		await dispatchWebSocketMessage(registration, conn, `{"text": "hi"}`);
		await dispatchWebSocketClose(registration, conn, 1000, "", true);
		expect(sends.map((s) => s.data)).toEqual(["hi"]);
	});

	test("fails a fetch event nothing answered", async () => {
		const registration = await setupScope();
		addShovelListener("fetch", () => {
			throw new Unauthorized("bad token");
		});
		await expect(
			dispatchFetchEvent(registration, new Request("http://localhost/")),
		).rejects.toThrow("bad token");
	});

	test("doesn't replace an answer already given", async () => {
		const registration = await setupScope();
		addShovelListener("fetch", (event: any) => {
			event.respondWith(new Response("ok"));
			throw new Error("too late");
		});
		const {response} = await dispatchFetchEvent(
			registration,
			new Request("http://localhost/"),
		);
		expect(await response!.text()).toBe("ok");
	});
});

test("messages for a closed connection are dropped, including queued ones", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();
	const seen: unknown[] = [];
	addShovelListener("fetch", (event: any) => event.upgradeWebSocket());
	addShovelListener("websocketmessage", (event: any) => {
		seen.push(event.data);
		if (event.data === "bad") event.source.close(1008, "banned");
	});
	const conn = await accept(registration, relay);
	const dispatch = createOrderedDispatch();
	for (const data of ["ok", "bad", "queued"]) {
		dispatch.enqueueMessage(registration, conn, data);
	}
	await dispatch.drain();
	dispatch.enqueueMessage(registration, conn, "later");
	await dispatch.drain();
	expect(seen).toEqual(["ok", "bad"]);
});

test("too many messages waiting closes the connection with 1013", async () => {
	const registration = await setupScope();
	const {relay, closes} = createMockRelay();
	const seen: number[] = [];
	addShovelListener("fetch", (event: any) => event.upgradeWebSocket());
	addShovelListener("websocketmessage", (event: any) => {
		seen.push(event.data.length);
	});
	const conn = await accept(registration, relay);
	const dispatch = createOrderedDispatch();
	let opened!: () => void;
	dispatch.enqueue(conn.id, () => new Promise<void>((r) => (opened = r)));
	const megabyte = "x".repeat(1024 * 1024);
	for (let i = 0; i < 15; i++) {
		dispatch.enqueueMessage(registration, conn, megabyte);
	}
	expect(closes).toEqual([]);
	dispatch.enqueueMessage(registration, conn, megabyte);
	expect(closes.map((c) => c.code)).toEqual([1013]);
	await Promise.resolve();
	opened();
	await dispatch.drain();
	expect(seen).toEqual([]);
});
