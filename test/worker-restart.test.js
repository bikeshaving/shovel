/* eslint-disable no-restricted-properties -- Tests need process.cwd/env */
/**
 * Production servers whose workers die: a built app on Node and Bun, with one
 * worker (which owns the server) and with several.
 */

import {spawn} from "child_process";
import * as FS from "fs/promises";
import {createServer} from "net";
import {tmpdir} from "os";
import {join} from "path";

import {afterAll, beforeAll, describe, expect, test} from "bun:test";

import {buildForProduction} from "../src/commands/build.js";

const APP = `
import {appendFileSync, existsSync} from "node:fs";

appendFileSync(process.env.STARTS_FILE, "start\\n");
if (existsSync(process.env.BROKEN_FILE)) throw new Error("app is broken");
const id = crypto.randomUUID();

self.addEventListener("fetch", (event) => {
	const {pathname} = new URL(event.request.url);
	if (pathname === "/crash") {
		setTimeout(() => {
			throw new Error("crashed on purpose");
		}, 20);
	} else if (pathname === "/exit") {
		setTimeout(() => process.exit(0), 20);
	}
	event.respondWith(new Response(id));
});
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ask the system for a port that is free now. */
function freePort() {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "localhost", () => {
			const {port} = server.address();
			server.close(() => resolve(port));
		});
	});
}

let root;
const outDirs = {};

beforeAll(async () => {
	root = await FS.mkdtemp(join(tmpdir(), "shovel-worker-restart-"));
	await FS.symlink(
		join(process.cwd(), "node_modules"),
		join(root, "node_modules"),
		"dir",
	);
	// One after the other: a build finds its project by the current directory
	for (const platform of ["node", "bun"]) {
		const project = join(root, platform);
		await FS.mkdir(project);
		await FS.writeFile(join(project, "app.js"), APP);
		await FS.writeFile(
			join(project, "package.json"),
			JSON.stringify({name: "restart", type: "module"}),
		);
		await FS.writeFile(
			join(project, "shovel.json"),
			JSON.stringify({port: "$PORT", host: "localhost", workers: "$WORKERS"}),
		);
		const cwd = process.cwd();
		process.chdir(project);
		try {
			outDirs[platform] = join(project, "dist");
			await buildForProduction({
				entrypoint: join(project, "app.js"),
				outDir: outDirs[platform],
				verbose: false,
				platform,
			});
		} finally {
			process.chdir(cwd);
		}
	}
}, 60000);

afterAll(() => FS.rm(root, {recursive: true, force: true}));

async function startServer(platform, workers) {
	const port = await freePort();
	const brokenFile = join(root, `broken-${port}`);
	const startsFile = join(root, `starts-${port}`);
	const child = spawn(
		platform,
		[join(outDirs[platform], "server", "supervisor.js")],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				NODE_ENV: "production",
				PORT: String(port),
				WORKERS: String(workers),
				BROKEN_FILE: brokenFile,
				STARTS_FILE: startsFile,
			},
		},
	);
	let output = "";
	child.stdout.on("data", (data) => (output += data));
	child.stderr.on("data", (data) => (output += data));
	const exited = new Promise((resolve) => child.on("exit", resolve));

	/** The id of the worker that answers, or null if none does. */
	const get = async (path) => {
		try {
			const response = await fetch(`http://localhost:${port}${path}`, {
				headers: {Connection: "close"},
				signal: AbortSignal.timeout(3000),
			});
			return response.ok ? await response.text() : null;
		} catch (_err) {
			return null;
		}
	};
	return {
		child,
		exited,
		get,
		breakApp: () => FS.writeFile(brokenFile, ""),
		starts: async () =>
			(await FS.readFile(startsFile, "utf8")).trim().split("\n").length,
		output: () => output,
		waitFor: async (check) => {
			const deadline = Date.now() + 10000;
			while (Date.now() < deadline) {
				if (await check()) return;
				await sleep(50);
			}
			throw new Error(`Timed out waiting. Server output:\n${output}`);
		},
	};
}

for (const platform of ["node", "bun"]) {
	for (const workers of [1, 2]) {
		describe(`${platform}, ${workers} worker(s)`, () => {
			test.concurrent(
				"replaces workers that die, and exits with 1 when it can't",
				async () => {
					const server = await startServer(platform, workers);
					try {
						await server.waitFor(() => server.get("/"));
						await server.waitFor(
							async () => (await server.starts()) === workers,
						);

						for (const [i, path] of ["/crash", "/exit"].entries()) {
							const dead = await server.get(path);
							expect(dead).not.toBeNull();
							await server.waitFor(
								async () => (await server.starts()) === workers + i + 1,
							);
							await server.waitFor(() => server.get("/"));
							// Every worker answers again, and not the dead one
							for (let n = 0; n < 10; n++) {
								const id = await server.get("/");
								expect(id).not.toBeNull();
								expect(id).not.toBe(dead);
							}
						}

						await server.breakApp();
						const killing = (async () => {
							while (server.child.exitCode === null) {
								await server.get("/crash");
								await sleep(100);
							}
						})();
						expect(await server.exited).toBe(1);
						await killing;
						expect(server.output()).toContain("No workers left");
					} finally {
						server.child.kill("SIGKILL");
					}
				},
				60000,
			);

			test.concurrent(
				"still exits with 0 on SIGTERM",
				async () => {
					const server = await startServer(platform, workers);
					try {
						await server.waitFor(() => server.get("/"));
						await server.waitFor(
							async () => (await server.starts()) === workers,
						);
						await server.get("/crash");
						await server.waitFor(
							async () => (await server.starts()) === workers + 1,
						);
						await server.waitFor(() => server.get("/"));
						const count = await server.starts();
						server.child.kill("SIGTERM");
						expect(await server.exited).toBe(0);
						expect(await server.starts()).toBe(count);
					} finally {
						server.child.kill("SIGKILL");
					}
				},
				30000,
			);
		});
	}
}
