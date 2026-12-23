import {mkdtemp, mkdir, rm, symlink, writeFile} from "node:fs/promises";
import {request as httpRequest} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test, expect, describe, beforeAll, afterAll} from "bun:test";
import type {DevServer} from "@b9g/platform/module";
import {createWebDevServer} from "../src/dev-server.js";

let dir: string;
let server: DevServer;
let port: number;
let workerPath: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "shovel-web-dev-"));
	workerPath = join(dir, "dist", "server", "worker.js");
	await mkdir(join(dir, "dist", "server"), {recursive: true});
	await mkdir(join(dir, "dist", "public", "assets"), {recursive: true});
	await writeFile(workerPath, "/* one */");
	await writeFile(join(dir, "secret.txt"), "secret");
	const assets = join(dir, "dist", "public", "assets");
	await writeFile(join(assets, "a b.css"), "body {}");
	await symlink(join(dir, "secret.txt"), join(assets, "link.txt"));
	server = await createWebDevServer({port: 0, host: "127.0.0.1", workerPath});
	port = Number(new URL(server.url).port);
});

afterAll(async () => {
	await server?.close();
	await rm(dir, {recursive: true, force: true});
});

/** Send a path as it is. fetch() would normalize it. */
function get(
	path: string,
	{method = "GET", headers = {} as Record<string, string>} = {},
): Promise<{status: number; type: string; body: string}> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{host: "127.0.0.1", port, path, method, headers},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (body += chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode!,
						type: res.headers["content-type"] ?? "",
						body,
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

const PAGE = {"Sec-Fetch-Mode": "navigate"};

describe("web dev server", () => {
	test("reports the port it was given", () => {
		expect(port).toBeGreaterThan(0);
	});

	test("serves the worker and the live reload script", async () => {
		expect(await get("/sw.js?x=1")).toEqual({
			status: 200,
			type: "text/javascript",
			body: "/* one */",
		});
		const client = await get("/__shovel/client.js");
		expect(client.status).toBe(200);
		expect(() => new Function(client.body)).not.toThrow();
	});

	test("serves assets from any path, not only /static/", async () => {
		expect(await get("/assets/a%20b.css")).toEqual({
			status: 200,
			type: "text/css",
			body: "body {}",
		});
		const head = await get("/assets/a%20b.css", {method: "HEAD"});
		expect(head).toMatchObject({status: 200, body: ""});
	});

	test("answers a page load with the shell, and anything else with 404", async () => {
		expect((await get("/some/page", {headers: PAGE})).body).toContain(
			'register("/sw.js")',
		);
		expect((await get("/", {headers: {Accept: "text/html"}})).status).toBe(200);
		// The worker must not store the shell as an asset
		expect((await get("/assets/missing.css")).status).toBe(404);
		expect((await get("/assets")).status).toBe(404);
	});

	test("does not serve files outside the public directory", async () => {
		for (const path of [
			"/../server/worker.js",
			"/assets/../../../secret.txt",
			"/%2e%2e/server/worker.js",
			"/..%2fserver%2fworker.js",
			"/assets/..%2f..%2f..%2fsecret.txt",
			"/assets/link.txt",
			"//etc/passwd",
		]) {
			const {status, body} = await get(path);
			expect([path, status, body]).toEqual([path, 404, "Not Found"]);
		}
	});

	test("survives malformed requests", async () => {
		expect((await get("/%")).status).toBe(400);
		expect((await get("/a%00b")).status).toBe(400);
		expect((await get("//")).status).toBe(404);
		expect((await get("/", {method: "POST"})).status).toBe(405);
	});

	test("refuses a Host that is a foreign name", async () => {
		const status = async (host: string) =>
			(await get("/sw.js", {headers: {Host: host}})).status;
		expect(await status("evil.example")).toBe(403);
		expect(await status(`localhost.evil.example:${port}`)).toBe(403);
		expect(await status("127.0.0.1.evil.example")).toBe(403);
		expect(await status(`localhost:${port}`)).toBe(200);
		expect(await status(`app.localhost:${port}`)).toBe(200);
		expect(await status("192.168.1.2")).toBe(200);
		expect(await status("[::1]:80")).toBe(200);
	});

	test("announces the build on connection and after a reload", async () => {
		const response = await fetch(server.url + "/__shovel/events");
		expect(response.headers.get("content-type")).toBe("text/event-stream");
		// Another site must not be able to read this
		expect(response.headers.has("access-control-allow-origin")).toBe(false);
		const reader = response
			.body!.pipeThrough(new TextDecoderStream())
			.getReader();
		const first = (await reader.read()).value!;
		expect(first).toMatch(/^event: build\ndata: [0-9a-f]{16}\n\n$/);

		await writeFile(workerPath, "/* two */");
		await server.reload(workerPath);
		const second = (await reader.read()).value!;
		expect(second).toMatch(/^event: build\ndata: [0-9a-f]{16}\n\n$/);
		expect(second).not.toBe(first);
		expect((await get("/sw.js")).body).toBe("/* two */");
		await reader.cancel();
	});

	test("keeps serving the last build when a rebuild fails", async () => {
		const {body} = await get("/sw.js");
		// esbuild deletes the output of a failed build
		await rm(workerPath);
		expect(await get("/sw.js")).toMatchObject({status: 200, body});
		await writeFile(workerPath, body);
	});

	test("rejects if the port is taken", async () => {
		await expect(
			createWebDevServer({port, host: "127.0.0.1", workerPath}),
		).rejects.toThrow();
	});

	test("close() does not wait for open event streams", async () => {
		const other = await createWebDevServer({
			port: 0,
			host: "0.0.0.0",
			workerPath,
		});
		expect(other.url).toStartWith("http://localhost:");
		const url = other.url.replace("localhost", "127.0.0.1");
		await fetch(url + "/__shovel/events");
		await other.close();
	});
});
