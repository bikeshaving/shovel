import {mkdtempSync, rmSync} from "fs";
import {connect} from "net";
import {tmpdir} from "os";
import {join} from "path";

import {getLogger} from "@logtape/logtape";
import {afterEach, beforeEach, describe, expect, mock, test} from "bun:test";

import {NodePlatform} from "../src/index.js";

const logger = getLogger(["test", "platform-node"]);

/**
 * Send a raw HTTP request so the Host header and request-target can be
 * controlled exactly. Resolves with the full raw response.
 */
function rawRequest(port: number, lines: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let data = "";
		socket.on("data", (chunk) => (data += chunk));
		socket.on("end", () => resolve(data));
		socket.on("error", reject);
		socket.write(lines.join("\r\n") + "\r\n\r\n");
	});
}

describe("NodePlatform", () => {
	let platform: NodePlatform;
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "node-platform-test-"));
		platform = new NodePlatform({cwd: tempDir});
	});

	afterEach(async () => {
		await platform.dispose();
		try {
			rmSync(tempDir, {recursive: true, force: true});
		} catch (err) {
			logger.debug`Cleanup of ${tempDir} failed: ${err}`;
		}
	});

	test("should have correct name", () => {
		expect(platform.name).toBe("node");
	});

	test("should create platform with default options", () => {
		const defaultPlatform = new NodePlatform();
		expect(defaultPlatform.name).toBe("node");
		expect(defaultPlatform).toBeDefined();
	});

	test("should create HTTP server", async () => {
		const mockHandler = mock(() => Promise.resolve(new Response("OK")));
		const server = platform.createServer(mockHandler, {
			port: 8080,
			host: "127.0.0.1",
		});

		expect(server).toBeDefined();
		expect(server.address().port).toBe(8080);
		expect(server.address().host).toBe("127.0.0.1");
		expect(server.url).toBe("http://127.0.0.1:8080");
		expect(server.ready).toBe(false); // Not listening yet
	});

	test("should handle server listen and close", async () => {
		const handler = mock(() => Promise.resolve(new Response("OK")));
		const server = platform.createServer(handler, {
			port: 0, // Use random port
		});

		// Test listen
		await server.listen();
		expect(server.ready).toBe(true);

		// Test close
		await server.close();
		expect(server.ready).toBe(false);
	});

	test("should reload workers via serviceWorker container", async () => {
		// Create a mock for the reloadWorkers method
		const mockReload = mock(() => Promise.resolve());

		// Mock the serviceWorker.reloadWorkers method directly
		(platform.serviceWorker as any).reloadWorkers = mockReload;

		await platform.reloadWorkers("new-entrypoint.js");
		expect(mockReload).toHaveBeenCalledWith("new-entrypoint.js");
	});

	test("should dispose resources via serviceWorker container", async () => {
		// Create a mock for the terminate method
		const mockTerminate = mock(() => Promise.resolve());

		// Mock the serviceWorker.terminate method directly
		(platform.serviceWorker as any).terminate = mockTerminate;

		await platform.dispose();
		expect(mockTerminate).toHaveBeenCalled();
	});

	test("should convert Node.js request to Web API Request", async () => {
		const handler = mock((req: Request) => {
			expect(req).toBeInstanceOf(Request);
			expect(req.url).toContain("http://");
			return Promise.resolve(new Response("OK"));
		});

		const server = platform.createServer(handler, {port: 0, host: "127.0.0.1"});
		await server.listen();

		// Make a request to the server
		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/test`);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("OK");

		await server.close();
	});

	test("should handle POST requests with body", async () => {
		const handler = mock(async (req: Request) => {
			const body = await req.text();
			expect(body).toBe("test data");
			expect(req.method).toBe("POST");
			return new Response("Received");
		});

		const server = platform.createServer(handler, {port: 0, host: "127.0.0.1"});
		await server.listen();

		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/test`, {
			method: "POST",
			body: "test data",
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Received");

		await server.close();
	});

	test("should handle request errors gracefully", async () => {
		const handler = mock(() => {
			throw new Error("Handler error");
		});

		const server = platform.createServer(handler, {port: 0, host: "127.0.0.1"});
		await server.listen();

		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/test`);
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("Internal Server Error");

		await server.close();
	});

	test("should stream response body", async () => {
		const handler = mock(() => {
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("chunk1"));
					controller.enqueue(new TextEncoder().encode("chunk2"));
					controller.close();
				},
			});
			return Promise.resolve(new Response(stream));
		});

		const server = platform.createServer(handler, {port: 0, host: "127.0.0.1"});
		await server.listen();

		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/test`);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("chunk1chunk2");

		await server.close();
	});

	describe("request URL construction", () => {
		const echoURL = (req: Request) =>
			Promise.resolve(new Response(null, {headers: {"x-url": req.url}}));

		async function requestURL(
			lines: string[],
		): Promise<{status: number; body: string | undefined; port: number}> {
			const server = platform.createServer(echoURL, {
				port: 0,
				host: "127.0.0.1",
			});
			await server.listen();
			try {
				const raw = await rawRequest(server.address().port, lines);
				const status = Number(raw.split(" ")[1]);
				const body = /^x-url: (.*)$/im.exec(raw)?.[1];
				return {status, body, port: server.address().port};
			} finally {
				await server.close();
			}
		}

		test("rejects a Host header containing a path", async () => {
			const {status} = await requestURL([
				"GET /public HTTP/1.1",
				"Host: x/admin",
				"Connection: close",
			]);
			expect(status).toBe(400);
		});

		test("rejects a Host header containing a fragment", async () => {
			const {status} = await requestURL([
				"GET /admin/secret HTTP/1.1",
				"Host: x#",
				"Connection: close",
			]);
			expect(status).toBe(400);
		});

		test("accepts hostname, IPv4 and IPv6 Host headers", async () => {
			for (const [host, expected] of [
				["example.com", "http://example.com/a?b=1"],
				["127.0.0.1:8080", "http://127.0.0.1:8080/a?b=1"],
				["[::1]:8080", "http://[::1]:8080/a?b=1"],
			]) {
				const {status, body} = await requestURL([
					"GET /a?b=1 HTTP/1.1",
					`Host: ${host}`,
					"Connection: close",
				]);
				expect(status).toBe(200);
				expect(body).toBe(expected);
			}
		});

		test("falls back to the server address when Host is missing", async () => {
			const {status, body, port} = await requestURL(["GET /a HTTP/1.0"]);
			expect(status).toBe(200);
			expect(body).toBe(`http://127.0.0.1:${port}/a`);
		});

		test("absolute-form request-target cannot change the authority", async () => {
			const {status, body} = await requestURL([
				"GET http://other.test/admin?x=1 HTTP/1.1",
				"Host: example.com",
				"Connection: close",
			]);
			expect(status).toBe(200);
			expect(body).toBe("http://example.com/admin?x=1");
		});

		test("scheme-relative request-target cannot change the authority", async () => {
			const {status, body} = await requestURL([
				"GET //other.test/admin HTTP/1.1",
				"Host: example.com",
				"Connection: close",
			]);
			expect(status).toBe(200);
			expect(body).toBe("http://example.com//other.test/admin");
		});
	});

	test("should send every Set-Cookie header", async () => {
		const handler = () => {
			const headers = new Headers();
			headers.append("set-cookie", "a=1");
			headers.append("set-cookie", "b=2");
			return Promise.resolve(new Response("OK", {headers}));
		};

		const server = platform.createServer(handler, {port: 0, host: "127.0.0.1"});
		await server.listen();

		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/test`);
		expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);

		await server.close();
	});

	test("should use custom port and host", () => {
		const customPlatform = new NodePlatform({port: 9090, host: "0.0.0.0"});

		expect((customPlatform as any).options.port).toBe(9090);
		expect((customPlatform as any).options.host).toBe("0.0.0.0");
	});

	test("should use custom cwd", () => {
		const customCwd = "/custom/path";
		const customPlatform = new NodePlatform({cwd: customCwd});

		expect((customPlatform as any).options.cwd).toBe(customCwd);
	});
});

describe("Streaming responses", () => {
	test(
		"read no faster than the client, and stop when it leaves",
		async () => {
			let produced = 0;
			let cancelled!: () => void;
			const cancel = new Promise<void>((resolve) => (cancelled = resolve));
			const chunk = new Uint8Array(64 * 1024);
			const platform = new NodePlatform({port: 0, host: "127.0.0.1"});
			const server = platform.createServer(async () => new Response(
				new ReadableStream({
					pull(controller) {
						produced += chunk.length;
						controller.enqueue(chunk);
					},
					cancel: cancelled,
				}),
			));
			await server.listen();
			try {
				const socket = connect(server.address().port, "127.0.0.1");
				socket.on("error", () => {});
				socket.write("GET / HTTP/1.1\r\nHost: a.test\r\n\r\n");
				await new Promise((resolve) => socket.once("data", resolve));
				socket.pause();
				await new Promise((resolve) => setTimeout(resolve, 300));
				const stalled = produced;
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(produced).toBe(stalled);
				expect(produced).toBeLessThan(64 * 1024 * 1024);
				socket.destroy();
				await cancel;
			} finally {
				await server.close();
			}
		},
		5000,
	);
});
