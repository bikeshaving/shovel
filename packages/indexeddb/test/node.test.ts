/**
 * SQLiteBackend under Node, where it runs on the built-in node:sqlite. The
 * bundle is run from a temporary directory, so better-sqlite3 cannot be
 * found: passing means node:sqlite did the work.
 */

import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {describe, expect, it} from "bun:test";

/** Whether a `node` on PATH has node:sqlite (Node 22.13 and later) */
function nodeHasSQLite(): boolean {
	const result = Bun.spawnSync(
		["node", "-e", "require('node:sqlite')"],
		{stderr: "ignore"},
	);
	return result.exitCode === 0;
}

describe("bundling for Node", () => {
	it("leaves bun:sqlite and better-sqlite3 unresolved, as Shovel's build does", async () => {
		// esbuild, which Shovel's platforms build with, fails on an unresolvable
		// import unless it is marked external or sits inside a try
		const {build} = await import("esbuild");
		const result = await build({
			entryPoints: [join(import.meta.dir, "..", "src", "sqlite.ts")],
			bundle: true,
			write: false,
			platform: "node",
			format: "esm",
			external: ["node:*"],
			logLevel: "silent",
		});
		expect(result.errors).toEqual([]);
	});
});

describe.if(nodeHasSQLite())("SQLiteBackend on Node", () => {
	it("writes, persists and reads back through node:sqlite", async () => {
		const result = await Bun.build({
			entrypoints: [join(import.meta.dir, "fixtures", "node-session.ts")],
			target: "node",
			format: "esm",
			external: ["bun:sqlite", "better-sqlite3"],
		});
		expect(result.success).toBe(true);
		const directory = mkdtempSync(join(tmpdir(), "idb-node-"));
		const script = join(directory, "session.mjs");
		writeFileSync(script, await result.outputs[0].text());

		const child = Bun.spawnSync(["node", script, join(directory, "data")]);
		// Some Node versions warn that node:sqlite is experimental, on stderr
		expect({exitCode: child.exitCode, stderr: child.stderr.toString()}).toEqual(
			{exitCode: 0, stderr: expect.not.stringContaining("Error")},
		);
		expect(JSON.parse(child.stdout.toString())).toEqual({
			adults: ["Ada", "Alan"],
			born: "1815-12-10T00:00:00.000Z",
			tags: ["math"],
			bytes: [1, 2, 3],
		});
	});
});
