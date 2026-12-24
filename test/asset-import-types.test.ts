/**
 * Type-level tests for `with {type: "asset"}` imports.
 *
 * Attributed ambient module declarations need TypeScript 7.1+, while this repo
 * is on TypeScript 5, so the fixture carries its own compiler. Install it with:
 *
 *   cd test/fixtures/asset-import-types && npm install --no-package-lock
 *
 * These tests are skipped when that compiler is not installed.
 */
import {spawnSync} from "child_process";
import {existsSync} from "fs";
import {cp, mkdtemp, writeFile} from "fs/promises";
import {tmpdir} from "os";
import {join} from "path";

import {describe, expect, test} from "bun:test";

const fixtureDir = join(import.meta.dir, "fixtures", "asset-import-types");
const tsc = join(fixtureDir, "node_modules", ".bin", "tsc");
const hasTSC = existsSync(tsc);

function runTSC(projectDir: string): {status: number | null; output: string} {
	const result = spawnSync(
		tsc,
		["-p", join(projectDir, "tsconfig.json"), "--pretty", "false"],
		{encoding: "utf8"},
	);
	return {status: result.status, output: result.stdout + result.stderr};
}

describe.skipIf(!hasTSC)('type: "asset" import types (TypeScript 7.1+)', () => {
	test("fixture type assertions hold", () => {
		const {status, output} = runTSC(fixtureDir);
		expect(output).toBe("");
		expect(status).toBe(0);
	});

	test("a wrong assertion is reported (control)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "asset-import-types-"));
		await cp(join(fixtureDir, "src"), join(dir, "src"), {recursive: true});
		await cp(join(fixtureDir, "tsconfig.json"), join(dir, "tsconfig.json"));
		await cp(
			join(fixtureDir, "asset-imports.d.ts"),
			join(dir, "asset-imports.d.ts"),
		);
		await writeFile(
			join(dir, "src", "control.ts"),
			`import url from "./client.ts" with {type: "asset", assetBase: "/"};
export const n: number = url;
`,
		);

		const {status, output} = runTSC(dir);
		expect(status).not.toBe(0);
		expect(output).toContain(
			"control.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.",
		);
	});
});
