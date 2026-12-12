import {test, expect, beforeEach} from "bun:test";
import {
	ShovelServiceWorkerRegistration,
	ServiceWorkerGlobals,
	ShovelWebSocketConnection,
	ShovelBroadcastChannel,
	dispatchFetchEvent,
	dispatchWebSocketOpen,
	dispatchWebSocketMessage,
	dispatchWebSocketClose,
	kGetUpgradeResult,
	kGetConnectionState,
	runLifecycle,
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
			| Array<EventListener>
			| undefined;
		if (handlers) {
			for (const h of handlers)
				(globalThis as any).removeEventListener(type, h);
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
		(globalThis as any)[`__shovelTestHandlers_${type}`] as Array<EventListener>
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

test("upgradeWebSocket throws without Upgrade header", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	let caught: Error | null = null;
	addShovelListener("fetch", (event: any) => {
		try {
			event.upgradeWebSocket();
		} catch (err) {
			caught = err as Error;
			event.respondWith(new Response("not ws", {status: 400}));
		}
	});

	const request = new Request("http://localhost/plain");
	await dispatchFetchEvent(registration, request, {wsRelay: relay});
	expect(caught).not.toBeNull();
	expect(caught!.message).toMatch(/Upgrade: websocket/);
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

	let accepted = false;
	const {event, response} = await dispatchFetchEvent(
		registration,
		upgradeRequest(),
		{
			wsRelay: relay,
			onUpgrade() {
				accepted = true;
			},
		},
	);
	expect(response!.status).toBe(401);
	expect(event[kGetUpgradeResult]()).toBeNull();
	expect(accepted).toBe(false);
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

test("onUpgrade fires once the upgrade is accepted", async () => {
	const registration = await setupScope();
	const {relay} = createMockRelay();

	addShovelListener("fetch", (event: any) => {
		event.upgradeWebSocket(Promise.resolve({}));
	});

	let observed: ShovelWebSocketConnection | null = null;
	const {event} = await dispatchFetchEvent(registration, upgradeRequest(), {
		wsRelay: relay,
		onUpgrade(conn) {
			observed = conn;
		},
	});
	expect(observed).not.toBeNull();
	expect(observed!).toBe(event[kGetUpgradeResult]()!);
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
	conn1.subscribe(`user:alice`);

	const state = conn1[kGetConnectionState]();
	expect(state.id).toBe("conn-1");
	expect(state.data).toEqual({userId: "alice"});
	expect(state.subscribedChannels.sort()).toEqual(["room:lobby", "user:alice"]);
	conn1._releaseSubscriptions();

	// Simulate rehydration: construct a fresh connection with the stored state
	const {relay: relay2, sends} = createMockRelay();
	const conn2 = new ShovelWebSocketConnection({
		...state,
		relay: relay2,
	});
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
	const conn = new ShovelWebSocketConnection({
		id: "curl",
		url,
		relay,
	});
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
	const platformPromises: Promise<unknown>[] = [];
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
