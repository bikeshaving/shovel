import * as HTTP from "node:http";
import * as NET from "node:net";

import {Unauthorized} from "@b9g/http-errors";
import {
	runLifecycle,
	ServiceWorkerGlobals,
	ShovelBroadcastChannel,
	ShovelServiceWorkerRegistration,
} from "@b9g/platform/runtime";
import {afterEach, expect, test} from "bun:test";
import WebSocket from "ws";

import {attachNodeWebSocketHandler} from "../src/_websocket.js";

/**
 * End-to-end Node.js WebSocket tests. Spins up a real http.Server, installs
 * the Shovel upgrade handler, and drives it with the `ws` client.
 */

let server: HTTP.Server | null = null;
let cleanup: (() => Promise<void>) | null = null;
let port = 0;

afterEach(async () => {
	if (cleanup) await cleanup();
	cleanup = null;
	if (server) {
		const s = server;
		server = null;
		// Force-close any lingering connections so close() doesn't wait for
		// keep-alive timeouts.
		(s as any).closeAllConnections?.();
		await new Promise<void>((r) => s.close(() => r()));
	}
});

async function startServer(
	setupHandlers: (registration: ShovelServiceWorkerRegistration) => void |
		Promise<void>,
): Promise<string> {
	// Reset globals between tests by removing any leftover listeners.
	for (const type of [
		"fetch",
		"websocketopen",
		"websocketmessage",
		"websocketclose",
	]) {
		const existing = (globalThis as any)[`__wsNodeTest_${type}`] as
			EventListener[] | undefined;
		if (existing) {
			for (const h of existing) {
				(globalThis as any).removeEventListener(type, h);
			}
		}
		(globalThis as any)[`__wsNodeTest_${type}`] = [];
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

	server = HTTP.createServer((_req, res) => {
		// Handle non-upgrade requests with a default 404 (tests don't use these)
		res.statusCode = 404;
		res.end();
	});
	cleanup = attachNodeWebSocketHandler(server, registration);
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
	const addr = server!.address();
	port = typeof addr === "object" && addr ? addr.port : 0;
	return `ws://127.0.0.1:${port}`;
}

function addShovelListener(
	type: "fetch" | "websocketopen" | "websocketmessage" | "websocketclose",
	handler: EventListener,
): void {
	(globalThis as any).addEventListener(type, handler);
	((globalThis as any)[`__wsNodeTest_${type}`] as EventListener[]).push(
		handler,
	);
}

function connect(url: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		ws.once("open", () => resolve(ws));
		ws.once("error", reject);
	});
}

function waitForMessage(ws: WebSocket): Promise<string> {
	return new Promise((resolve) => {
		ws.once("message", (data) => resolve(data.toString("utf8")));
	});
}

function waitForClose(ws: WebSocket): Promise<{code: number; reason: string}> {
	return new Promise((resolve) => {
		ws.once("close", (code, reason) =>
			resolve({code, reason: reason.toString("utf8")}),
		);
	});
}

test(
	"echo: handler sends data back to the sender",
	async () => {
		const url = await startServer((_registration) => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				event.source.send(`echo: ${event.data}`);
			});
		});

		const ws = await connect(url);
		const messagePromise = waitForMessage(ws);
		ws.send("hello");
		expect(await messagePromise).toBe("echo: hello");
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
	"close-during-upgrade: handler calls conn.close, client sees close frame",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketopen", (event: any) => {
				const ws = event.source;
				ws.close(4001, "no access");
			});
		});

		const ws = await connect(url);
		const {code, reason} = await waitForClose(ws);
		expect(code).toBe(4001);
		expect(reason).toBe("no access");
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
		// Give the server a moment to process the close frame
		await new Promise((r) => setTimeout(r, 50));
		expect(closeCodes).toEqual([1000]);
	},
	5000,
);

test(
	"websocketclose reports wasClean=true for app-defined close codes (4000-4999)",
	async () => {
		// RFC 6455 reserves 4000-4999 for application use; closing with one of
		// these via the standard close handshake is still a clean close. The
		// previous implementation hard-coded `wasClean = code === 1000 || 1001`,
		// which marked legitimate app-level closes as transport failures.
		const events: Array<{code: number; wasClean: boolean}> = [];
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketclose", (event: any) => {
				events.push({code: event.code, wasClean: event.wasClean});
			});
		});

		const ws = await connect(url);
		ws.close(4001, "app reason");
		await waitForClose(ws);
		await new Promise((r) => setTimeout(r, 50));
		expect(events).toEqual([{code: 4001, wasClean: true}]);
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
		const messagePromise = waitForMessage(ws);

		// Give the connection a tick to fully establish
		await new Promise((r) => setTimeout(r, 20));

		const publisher = new ShovelBroadcastChannel("room:lobby");
		publisher.postMessage("broadcast");

		expect(await messagePromise).toBe("broadcast");
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

test(
	"multiple clients: each gets its own id and receives its own messages",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.upgradeWebSocket();
			});
			addShovelListener("websocketmessage", (event: any) => {
				event.source.send(`${event.source.id}:${event.data}`);
			});
		});

		const a = await connect(url);
		const b = await connect(url);

		const aMsg = waitForMessage(a);
		const bMsg = waitForMessage(b);
		a.send("hi");
		b.send("hello");
		const aReply = await aMsg;
		const bReply = await bMsg;

		// The id portion is a UUID, but we can assert structure
		expect(aReply).toMatch(/^[0-9a-f-]{36}:hi$/);
		expect(bReply).toMatch(/^[0-9a-f-]{36}:hello$/);
		// And different ids
		const aId = aReply.split(":")[0];
		const bId = bReply.split(":")[0];
		expect(aId).not.toBe(bId);

		a.close();
		b.close();
		await Promise.all([waitForClose(a), waitForClose(b)]);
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
				// Echo the binary payload verbatim
				event.source.send(event.data);
			});
		});

		const ws = await connect(url);
		ws.binaryType = "arraybuffer";
		const received = new Promise<ArrayBuffer>((resolve) => {
			ws.once("message", (data) => {
				// ws gives Node Buffer or ArrayBuffer depending on binaryType
				if (data instanceof ArrayBuffer) resolve(data);
				else resolve(new Uint8Array(data as Buffer).buffer as ArrayBuffer);
			});
		});
		const payload = new Uint8Array([1, 2, 3, 4, 5]);
		ws.send(payload);
		const got = await received;
		expect(new Uint8Array(got)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
		ws.close();
		await waitForClose(ws);
	},
	5000,
);

// ─── Upgrade decisions, open ordering, close validation ────────────────────

test(
	"a rejected client that never closes its side is disconnected",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.respondWith(new Response("hello"));
			});
		});
		const {hostname, port} = new URL(url);
		// allowHalfOpen: don't answer the server's FIN with our own
		const socket = NET.connect({
			host: hostname,
			port: +port,
			allowHalfOpen: true,
		});
		socket.on("error", () => {});
		let received = "";
		socket.on("data", (chunk) => (received += chunk));
		socket.write(
			`GET / HTTP/1.1\r\nHost: ${hostname}:${port}\r\n` +
				"Connection: Upgrade\r\nUpgrade: x\r\n\r\n",
		);
		const connections = () =>
			new Promise<number>((resolve) =>
				server!.getConnections((_error, count) => resolve(count)),
			);
		await new Promise((resolve) => socket.once("end", resolve));
		expect(received).toStartWith("HTTP/1.1 200 OK");
		expect(received).toEndWith("hello");
		expect(await connections()).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(await connections()).toBe(0);
		socket.destroy();
	},
	5000,
);

test(
	"a cookie that can't be encoded rejects the upgrade with a 500",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				event.cookieStore.set("name", "\ud83d");
				event.upgradeWebSocket();
			});
		});
		expect((await rejectedHandshake(url)).status).toBe(500);
	},
	5000,
);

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
	"only a page on the server's own origin can connect by default",
	async () => {
		const url = await startServer(() => {
			addShovelListener("fetch", (event: any) => event.upgradeWebSocket());
		});
		const handshake = (origin: string) => new Promise<string>((resolve) => {
			const ws = new WebSocket(url, {origin});
			ws.once("open", () => {
				ws.close();
				resolve("open");
			});
			ws.once("error", (error) => resolve(error.message));
		});
		expect(await handshake("https://evil.test")).toContain("403");
		expect(await handshake(url.replace("ws:", "http:"))).toBe("open");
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

/** Send an upgrade request as raw bytes and return the response's text. */
async function rawUpgrade(lines: string[]): Promise<string> {
	const socket = NET.connect(port, "127.0.0.1");
	socket.end(
		[
			...lines,
			"Connection: Upgrade",
			"Upgrade: websocket",
			"Sec-WebSocket-Version: 13",
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			"",
			"",
		].join("\r\n"),
	);
	const chunks: Buffer[] = [];
	for await (const chunk of socket) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

test(
	"the upgrade request's URL can't be rewritten by its Host or target",
	async () => {
		const urls: string[] = [];
		await startServer(() => {
			addShovelListener("fetch", (event: any) => {
				urls.push(event.request.url);
				event.respondWith(new Response("no", {status: 403}));
			});
		});

		expect(
			await rawUpgrade(["GET /ws HTTP/1.1", "Host: example.com/admin?x="]),
		).toStartWith("HTTP/1.1 400");
		expect(urls).toEqual([]);

		expect(
			await rawUpgrade(["GET //evil.test/ws HTTP/1.1", "Host: example.com"]),
		).toStartWith("HTTP/1.1 403");
		expect(
			await rawUpgrade([
				"GET http://evil.test/ws?a=1 HTTP/1.1",
				"Host: example.com",
			]),
		).toStartWith("HTTP/1.1 403");
		expect(urls).toEqual([
			"http://example.com//evil.test/ws",
			"http://example.com/ws?a=1",
		]);
	},
	5000,
);
