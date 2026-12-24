/**
 * Tests that response headers survive the worker -> main thread boundary
 */

import * as FS from "fs";
import * as OS from "os";
import * as Path from "path";
import {fileURLToPath} from "url";

import {CustomCacheStorage} from "@b9g/cache";
import {MemoryCache} from "@b9g/cache/memory";
import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import * as ESBuild from "esbuild";

import {ServiceWorkerPool} from "../src/index.js";

describe("worker response headers", () => {
	let pool: ServiceWorkerPool;
	let tempDir: string;

	beforeAll(async () => {
		tempDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "worker-headers-test-"));

		// Import the runtime from source so the test covers this checkout
		const currentDir = Path.dirname(fileURLToPath(import.meta.url));
		const runtimePath = Path.resolve(currentDir, "../src/runtime.ts");

		const workerSourcePath = Path.join(tempDir, "headers-worker.ts");
		FS.writeFileSync(
			workerSourcePath,
			`
import {initWorkerRuntime, runLifecycle, startWorkerMessageLoop} from ${JSON.stringify(runtimePath)};

const {registration} = await initWorkerRuntime({config: {}});

self.addEventListener("fetch", (event: FetchEvent) => {
	const url = new URL(event.request.url);
	const headers = new Headers();
	headers.append("set-cookie", "a=1");
	headers.append("set-cookie", "b=2");
	if (url.pathname === "/typed") {
		headers.set("content-type", "application/json");
	}
	event.respondWith(new Response("ok", {headers}));
});

await runLifecycle(registration);
startWorkerMessageLoop(registration);
`,
		);

		const bundledWorkerPath = Path.join(tempDir, "headers-worker.js");
		await ESBuild.build({
			entryPoints: [workerSourcePath],
			bundle: true,
			format: "esm",
			platform: "node",
			target: "es2022",
			outfile: bundledWorkerPath,
			external: ["node:*"],
		});

		pool = new ServiceWorkerPool({
			workerCount: 1,
			requestTimeout: 5000,
			cwd: tempDir,
		}, bundledWorkerPath, new CustomCacheStorage((name) =>
			new MemoryCache(name),
		));
		await pool.init();
	});

	afterAll(async () => {
		if (pool) {
			await pool.terminate();
		}
		if (tempDir) {
			FS.rmSync(tempDir, {recursive: true, force: true});
		}
	});

	it("keeps every Set-Cookie header", async () => {
		const response = await pool.handleRequest(
			new Request("http://localhost/test"),
		);
		expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
	});

	it("keeps an explicit Content-Type", async () => {
		const response = await pool.handleRequest(
			new Request("http://localhost/typed"),
		);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
	});
});
