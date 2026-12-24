import {join} from "node:path";
import {runInNewContext} from "node:vm";

import {describe, expect, it} from "bun:test";

/** Bundle a file the way a browser build would. */
async function bundle(...path: string[]): Promise<string> {
	const result = await Bun.build({
		entrypoints: [join(import.meta.dir, "..", ...path)],
		target: "browser",
		format: "iife",
	});
	expect(result.success).toBe(true);
	expect(result.outputs).toHaveLength(1);
	return result.outputs[0].text();
}

describe("outside Node", () => {
	it("the core and the memory backend import no Node modules", async () => {
		for (const entry of ["index.ts", "memory.ts"]) {
			const code = await bundle("src", entry);
			expect(code).not.toMatch(/\b(?:from|import|require)\s*\(?\s*["']node:/);
			expect(code).not.toContain("bun:");
		}
	});

	it("runs in a realm that has only web globals", async () => {
		const code = await bundle("test", "fixtures", "page-session.ts");
		// No process, require or Buffer: only what a page would have.
		const realm: Record<string, any> = {
			structuredClone,
			DOMException,
			Event,
			EventTarget,
			setTimeout,
			clearTimeout,
			queueMicrotask,
		};
		runInNewContext(code, realm, {filename: "page-session.js"});
		expect(JSON.parse(await realm.__session__)).toEqual({
			id: 2,
			seen: 1,
			count: 2,
			when: 0,
			bytes: [1, 2],
		});
	});
});
