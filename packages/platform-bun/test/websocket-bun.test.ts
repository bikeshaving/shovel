import {Unauthorized} from "@b9g/http-errors";
import {
	runLifecycle,
	ServiceWorkerGlobals,
	ShovelBroadcastChannel,
	ShovelServiceWorkerRegistration,
} from "@b9g/platform/runtime";
import {afterEach, expect, test} from "bun:test";

import {createBunWebSocketServer} from "../src/_websocket.js";

let server: any = null;
let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
	if (cleanup) await cleanup();
	cleanup = null;
	if (server) {
		server.stop(true);
		server = null;
	}
});

async function startServer(
	setupHandlers: (registration: ShovelServiceWorkerRegistration) => void |
		Promise<void>,
): Promise<string> {
	// Reset listeners between tests
	for (const type of [
		"fetch",
		"websocketopen",
		"websocketmessage",
		"websocketclose",
	]) {
		const existing = (globalThis as any)[`__wsBunTest_${type}`] as
			EventListener[] | undefined;
		if (existing) {
			for (const h of existing) {
				(globalThis as any).removeEventListener(type, h);
			}
		}
		(globalThis as any)[`__wsBunTest_${type}`] = [];
	}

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
	await setupHandlers(registration);
	await runLifecycle(registration);

	const adapter = createBunWebSocketServer(registration);
	cleanup = adapter.cleanup;
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: adapter.fetch,
		websocket: adapter.websocket,
	});
	return `ws://127.0.0.1:${server.port}`;
}

function addShovelListener(
	type: "fetch" | "websocketopen" | "websocketmessage" | "websocketclose",
	handler: EventListener,
): void {
	(globalThis as any).addEventListener(type, handler);
	((globalThis as any)[`__wsBunTest_${type}`] as EventListener[]).push(handler);
}

function connect(url: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		ws.addEventListener("open", () => resolve(ws), {once: true});
		ws.addEventListener("error", (e) => reject(e), {once: true});
	});
}

function waitForMessage(ws: WebSocket): Promise<string | ArrayBuffer> {
	return new Promise((resolve) => {
		ws.addEventListener("message", (e) => resolve(e.data), {once: true});
	});
}

function waitForClose(ws: WebSocket): Promise<{code: number; reason: string}> {
	return new Promise((resolve) => {
		ws.addEventListener(
			"close",
			(e) => resolve({code: e.code, reason: e.reason}),
			{once: true},
		);
	});
}

test(
	"echo: handler sends data back to the sender",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				event.source.send(`echo: ${event.data}`);
			});
		});

		const ws = await connect(url);
		const msg = waitForMessage(ws);
		ws.send("hello");
		expect(await msg).toBe("echo: hello");
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"greeting: connection.send() during upgrade is delivered",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketopen", (event: any) => {
				const ws = event.source;
				ws.send("welcome");
			});
		});

		const ws = await connect(url);
		expect(await waitForMessage(ws)).toBe("welcome");
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"subscribe: BC publish routes to subscribed connection",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketopen", (event: any) => {
				const ws = event.source;
				ws.subscribe("room:lobby");
			});
		});

		const ws = await connect(url);
		const msg = waitForMessage(ws);
		await new Promise((r) => setTimeout(r, 20));
		const publisher = new ShovelBroadcastChannel("room:lobby");
		publisher.postMessage("broadcast");
		expect(await msg).toBe("broadcast");
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"binary frame: ArrayBuffer round-trips",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				event.source.send(event.data);
			});
		});

		const ws = await connect(url);
		ws.binaryType = "arraybuffer";
		const msg = waitForMessage(ws);
		ws.send(new Uint8Array([9, 8, 7, 6]));
		const got = await msg;
		expect(got).toBeInstanceOf(ArrayBuffer);
		expect(new Uint8Array(got as ArrayBuffer)).toEqual(
			new Uint8Array([9, 8, 7, 6]),
		);
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"websocketclose fires with arrival code",
	async () => {
		const closeCodes: number[] = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketclose", (event: any) => {
				closeCodes.push(event.code);
			});
		});

		const ws = await connect(url);
		ws.close(1000, "client done");
		await waitForClose(ws);
		await new Promise((r) => setTimeout(r, 50));
		expect(closeCodes).toEqual([1000]);
	},
	5000,
);

// ─── Upgrade decisions, open ordering, close validation ────────────────────

/** Send a handshake that the server rejects; returns the HTTP response. */
async function rejectedHandshake(
	url: string,
): Promise<{status: number; body: string}> {
	const response = await fetch(url.replace("ws://", "http://"), {
		headers: {
			Upgrade: "websocket",
			Connection: "Upgrade",
			"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
			"Sec-WebSocket-Version": "13",
		},
	});
	return {status: response.status, body: await response.text()};
}

test(
	"a Response from upgradeWebSocket's promise rejects the handshake",
	async () => {
		const events: string[] = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket(
					(async () => new Response("nope", {status: 401}))(),
				);
			});
			addShovelListener("websocketopen", () => events.push("open"));
		});
		expect(await rejectedHandshake(url)).toEqual({status: 401, body: "nope"});
		expect(events).toEqual([]);
	},
	5000,
);

test(
	"a thrown HTTPError from upgradeWebSocket's promise keeps its status",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket(Promise.reject(new Unauthorized("bad token")));
			});
		});
		const {status, body} = await rejectedHandshake(url);
		expect(status).toBe(401);
		expect(body).toContain("bad token");
	},
	5000,
);

test(
	"upgradeWebSocket with an invalid value is a 500",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket(Promise.resolve(null));
			});
		});
		expect((await rejectedHandshake(url)).status).toBe(500);
	},
	5000,
);

test(
	"messages wait for an async websocketopen",
	async () => {
		const order: string[] = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener(
				"websocketopen",
				(async (event: any) => {
					await new Promise((r) => setTimeout(r, 50));
					event.source.subscribe("ready");
					order.push("open");
				}) as any,
			);
			addShovelListener("websocketmessage", (event: any) => {
				order.push(`message ${event.data}`);
				event.source.send(`echo: ${event.data}`);
			});
		});

		const ws = await connect(url);
		const echoed = waitForMessage(ws);
		// Sent as soon as the client sees the socket open, well within the
		// open handler's 50ms
		ws.send("1");
		expect(await echoed).toBe("echo: 1");
		expect(order).toEqual(["open", "message 1"]);
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"an invalid close() throws in the handler and leaves the socket usable",
	async () => {
		const errors: string[] = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				for (const [code, reason] of [
					[1006, "reserved"],
					[1000, "x".repeat(124)],
				] as const) {
					try {
						event.source.close(code, reason);
					} catch (err) {
						errors.push((err as DOMException).name);
					}
				}
				event.source.send("still open");
				event.source.close(4000, "bye");
			});
		});

		const ws = await connect(url);
		const message = waitForMessage(ws);
		const closed = waitForClose(ws);
		ws.send("go");
		expect(await message).toBe("still open");
		expect(await closed).toEqual({code: 4000, reason: "bye"});
		expect(errors).toEqual(["InvalidAccessError", "SyntaxError"]);
	},
	5000,
);

test(
	"a message over the size limit closes the connection",
	async () => {
		const sizes: number[] = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				sizes.push(event.data.byteLength);
			});
		});

		const ws = await connect(url);
		const closed = waitForClose(ws);
		ws.send(new Uint8Array(16 * 1024 * 1024 + 1));
		await closed;
		expect(sizes).toEqual([]);
	},
	10000,
);
