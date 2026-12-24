/**
 * Pool-mode WebSocket tests: a real ServiceWorkerPool whose worker runs the
 * runtime's message loop, behind the Node and Bun supervisor adapters. The
 * worker owns the connection and the supervisor owns the socket, so these
 * cover the ws:upgrade / ws:open / ws:message / ws:close protocol end to end.
 */

import * as FS from "fs";
import * as HTTP from "node:http";
import * as Net from "node:net";
import * as OS from "os";
import * as Path from "path";
import {fileURLToPath} from "url";

import {CustomCacheStorage} from "@b9g/cache";
import {MemoryCache} from "@b9g/cache/memory";
import {afterAll, beforeAll, describe, expect, test} from "bun:test";
import * as ESBuild from "esbuild";

import {createBunPoolWebSocketAdapter} from "../packages/platform-bun/src/_websocket.js";
import {attachNodePoolWebSocketHandler} from "../packages/platform-node/src/_websocket.js";
import {ServiceWorkerPool} from "../packages/platform/src/index.js";

const root = Path.resolve(Path.dirname(fileURLToPath(import.meta.url)), "..");

// Every event the worker sees is recorded, tagged by the `tag` query
// parameter, and served back on /events.
const APP = `
import {Unauthorized} from "@b9g/http-errors";

const events = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tagOf = (url) => new URL(url).searchParams.get("tag") ?? "";

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	const tag = tagOf(url);
	switch (url.pathname) {
		case "/events":
			event.respondWith(Response.json(events));
			return;
		case "/deny":
			event.upgradeWebSocket(sleep(5).then(() => new Response("nope", {status: 401})));
			return;
		case "/throw":
			event.upgradeWebSocket(Promise.reject(new Unauthorized("bad token")));
			return;
		case "/slow":
			event.upgradeWebSocket(sleep(300).then(() => ({data: {tag}})));
			return;
		case "/ws":
			event.upgradeWebSocket({data: {tag}});
			return;
		default:
			event.respondWith(new Response("http ok"));
	}
});

self.addEventListener("websocketopen", async (event) => {
	const {tag} = event.source.data;
	events.push("open " + tag);
	await sleep(50);
	events.push("opened " + tag);
});

self.addEventListener("websocketmessage", (event) => {
	events.push("message " + event.source.data.tag + " " + event.data);
	if (event.data === "flood") {
		const chunk = new Uint8Array(1024 * 1024);
		const timer = setInterval(() => event.source.send(chunk.buffer), 5);
		setTimeout(() => clearInterval(timer), 3000);
		return;
	}
	if (event.data === "ban") {
		event.source.close(1008, "banned");
		return;
	}
	if (event.data === "throw") throw new Error("handler threw");
	event.source.send("echo: " + event.data);
});

self.addEventListener("websocketclose", (event) => {
	events.push("close " + event.source.data.tag);
});
`;

let tempDir: string;
let workerPath: string;

beforeAll(async () => {
	tempDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "ws-pool-test-"));
	const runtimePath = Path.join(root, "packages/platform/src/runtime.ts");
	FS.writeFileSync(Path.join(tempDir, "app.js"), APP);
	const entry = Path.join(tempDir, "worker.ts");
	FS.writeFileSync(
		entry,
		`
import {initWorkerRuntime, runLifecycle, startWorkerMessageLoop} from ${JSON.stringify(runtimePath)};
const {registration} = await initWorkerRuntime({config: {}});
await import("./app.js");
await runLifecycle(registration);
startWorkerMessageLoop(registration);
`,
	);
	workerPath = Path.join(tempDir, "worker.js");
	await ESBuild.build({
		entryPoints: [entry],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "es2022",
		outfile: workerPath,
		external: ["node:*"],
		nodePaths: [Path.join(root, "node_modules")],
	});
});

afterAll(() => {
	FS.rmSync(tempDir, {recursive: true, force: true});
});

async function createPool(): Promise<ServiceWorkerPool> {
	const pool = new ServiceWorkerPool({
		workerCount: 1,
		requestTimeout: 5000,
		cwd: tempDir,
	}, workerPath, new CustomCacheStorage((name) => new MemoryCache(name)));
	await pool.init();
	return pool;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function events(base: string): Promise<string[]> {
	const response = await fetch(`${base}/events`);
	return response.json();
}

const HANDSHAKE = {
	Upgrade: "websocket",
	Connection: "Upgrade",
	"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
	"Sec-WebSocket-Version": "13",
};

/** Send a handshake the server rejects; returns the HTTP response. */
async function rejectedHandshake(
	url: string,
	headers: Record<string, string> = {},
): Promise<{status: number; body: string}> {
	const response = await fetch(url, {headers: {...HANDSHAKE, ...headers}});
	return {status: response.status, body: await response.text()};
}

function connect(url: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		ws.addEventListener("open", () => resolve(ws), {once: true});
		ws.addEventListener("error", (e) => reject(e), {once: true});
	});
}

function nextMessage(ws: WebSocket): Promise<unknown> {
	return new Promise((resolve) => {
		ws.addEventListener("message", (e) => resolve(e.data), {once: true});
	});
}

function closed(ws: WebSocket): Promise<void> {
	return new Promise((resolve) => {
		ws.addEventListener("close", () => resolve(), {once: true});
	});
}

/** Start a handshake on a raw socket and abandon it after `ms`. */
async function abortHandshake(
	port: number,
	path: string,
	ms: number,
): Promise<void> {
	const socket = Net.connect(port, "127.0.0.1");
	socket.on("error", () => {});
	await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
	socket.write(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
			Object.entries(HANDSHAKE).map(([k, v]) => `${k}: ${v}\r\n`).join("") +
			"\r\n",
	);
	await sleep(ms);
	socket.destroy();
}

/** Open a raw connection that never answers a close frame. */
async function rawConnect(
	port: number,
	path: string,
): Promise<{socket: Net.Socket; send(text: string): void}> {
	const socket = Net.connect(port, "127.0.0.1");
	socket.on("error", () => {});
	socket.write(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
			Object.entries(HANDSHAKE).map(([k, v]) => `${k}: ${v}\r\n`).join("") +
			"\r\n",
	);
	await new Promise((resolve) => socket.once("data", resolve));
	return {
		socket,

		/** Send a short text frame, masked with zeros. */
		send(text: string) {
			socket.write(
				Buffer.concat([
					Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]),
					Buffer.from(text),
				]),
			);
		},
	};
}

/** Tests shared by both supervisors. */
function sharedTests(server: () => {base: string; port: number}): void {
	test(
		"a client that stops reading is disconnected",
		async () => {
			const {base, port} = server();
			const client = await rawConnect(port, "/ws?tag=stalled");
			client.send("flood");
			client.socket.pause();
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				if ((await events(base)).includes("close stalled")) break;
				await sleep(100);
			}
			expect(await events(base)).toContain("close stalled");
			client.socket.destroy();
		},
		10000,
	);

	test(
		"a client the app closed is no longer heard",
		async () => {
			const {base, port} = server();
			const client = await rawConnect(port, "/ws?tag=banned");
			client.send("ban");
			client.send("spam");
			await sleep(200);
			client.send("more");
			await sleep(200);
			expect(
				(await events(base)).filter((e) => e.startsWith("message banned")),
			).toEqual(["message banned ban"]);
			client.socket.destroy();
		},
		10000,
	);

	test(
		"a handler that throws doesn't take the server down",
		async () => {
			const {base} = server();
			const ws = await connect(`${base.replace("http", "ws")}/ws?tag=throws`);
			ws.send("throw");
			const echoed = nextMessage(ws);
			ws.send("still here");
			expect(await echoed).toBe("echo: still here");
			const done = closed(ws);
			ws.close();
			await done;
		},
		10000,
	);

	test("only a page on the server's own origin can connect by default", async () => {
		const {base} = server();
		const {status} = await rejectedHandshake(`${base}/ws?tag=evil`, {
			Origin: "https://evil.test",
		});
		expect(status).toBe(403);
		expect((await events(base)).filter((e) => e.includes("evil"))).toEqual([]);

		const ws = new WebSocket(
			`${base.replace("http", "ws")}/ws?tag=own`,
			{headers: {Origin: base}} as any,
		);
		await new Promise((resolve, reject) => {
			ws.addEventListener("open", resolve, {once: true});
			ws.addEventListener("error", reject, {once: true});
		});
		const done = closed(ws);
		ws.close();
		await done;
	});

	test(
		"websocketopen comes first, and messages wait for its async work",
		async () => {
			const {base} = server();
			const ws = await connect(`${base.replace("http", "ws")}/ws?tag=order`);
			const echoed = nextMessage(ws);
			ws.send("1");
			expect(await echoed).toBe("echo: 1");
			const done = closed(ws);
			ws.close();
			await done;
			await sleep(50);
			expect((await events(base)).filter((e) => e.includes("order"))).toEqual([
				"open order",
				"opened order",
				"message order 1",
				"close order",
			]);
		},
		10000,
	);

	test(
		"a Response rejects the upgrade with its status",
		async () => {
			const {base} = server();
			expect(await rejectedHandshake(`${base}/deny`)).toEqual({
				status: 401,
				body: "nope",
			});
		},
		10000,
	);

	test(
		"a thrown HTTPError keeps its status",
		async () => {
			const {base} = server();
			const {status, body} = await rejectedHandshake(`${base}/throw`);
			expect(status).toBe(401);
			expect(body).toContain("bad token");
		},
		10000,
	);

	test(
		"a handshake abandoned before the upgrade settles fires no events",
		async () => {
			const {base, port} = server();
			await abortHandshake(port, "/slow?tag=aborted", 50);
			// Past the 300ms decision and the supervisor's reply
			await sleep(600);
			expect((await events(base)).filter((e) => e.includes("aborted"))).toEqual(
				[],
			);
		},
		10000,
	);
}

describe("Node supervisor", () => {
	let pool: ServiceWorkerPool;
	let httpServer: HTTP.Server;
	let detach: () => Promise<void>;
	let base = "";
	let port = 0;

	beforeAll(async () => {
		pool = await createPool();
		httpServer = HTTP.createServer(async (req, res) => {
			// The plain-request path: what Node does with an Upgrade header
			// that has no "Connection: Upgrade"
			try {
				const response = await pool.handleRequest(
					new Request(`http://127.0.0.1${req.url}`, {
						headers: req.headers as HeadersInit,
					}),
				);
				res.statusCode = response.status;
				res.end(Buffer.from(await response.arrayBuffer()));
			} catch (_err) {
				res.statusCode = 500;
				res.end();
			}
		});
		detach = attachNodePoolWebSocketHandler(httpServer, pool);
		await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
		port = (httpServer.address() as Net.AddressInfo).port;
		base = `http://127.0.0.1:${port}`;
	});

	afterAll(async () => {
		await detach();
		httpServer.closeAllConnections();
		await new Promise<void>((r) => httpServer.close(() => r()));
		await pool.terminate();
	});

	sharedTests(() => ({base, port}));

	test(
		"an upgrade through handleRequest fires no events",
		async () => {
			const response = await new Promise<HTTP.IncomingMessage>((resolve) => {
				HTTP.get(
					`${base}/ws?tag=plainpath`,
					{headers: {Upgrade: "websocket"}},
					resolve,
				);
			});
			response.resume();
			expect(response.statusCode).toBe(500);
			await sleep(200);
			expect(
				(await events(base)).filter((e) => e.includes("plainpath")),
			).toEqual([]);
		},
		10000,
	);
});

describe("Bun supervisor", () => {
	let pool: ServiceWorkerPool;
	let bunServer: ReturnType<typeof Bun.serve>;
	let cleanup: () => Promise<void>;
	let base = "";
	let port = 0;

	beforeAll(async () => {
		pool = await createPool();
		const adapter = createBunPoolWebSocketAdapter(pool);
		cleanup = adapter.cleanup;
		bunServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: adapter.fetch,
			websocket: adapter.websocket,
		});
		port = bunServer.port as number;
		base = `http://127.0.0.1:${port}`;
	});

	afterAll(async () => {
		await cleanup();
		bunServer.stop(true);
		await pool.terminate();
	});

	sharedTests(() => ({base, port}));

	test(
		"a handshake Bun refuses fires no events",
		async () => {
			// An Upgrade header without a key: the worker accepts, Bun refuses
			const response = await fetch(`${base}/ws?tag=refused`, {
				headers: {Upgrade: "websocket", Connection: "Upgrade"},
			});
			expect(response.status).toBe(500);
			await response.text();
			await sleep(200);
			expect((await events(base)).filter((e) => e.includes("refused"))).toEqual(
				[],
			);
		},
		10000,
	);
});
