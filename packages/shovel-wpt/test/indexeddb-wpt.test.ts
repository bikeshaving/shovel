/**
 * The Web Platform Tests for IndexedDB, run with the real testharness.js
 * against both backends.
 *
 * Every `.any.js` file in wpt/IndexedDB runs, unmodified, in a process of its
 * own (src/real/child.ts). Nothing is skipped. What does not pass is written
 * down in test/expectations/indexeddb.json, and a test here fails when a
 * result differs from that file in either direction, so the file is always
 * the true list of what is missing.
 *
 * After fixing something, or updating the WPT checkout, regenerate it:
 *
 *   WPT_UPDATE_EXPECTATIONS=1 bun test packages/shovel-wpt/test/indexeddb-wpt.test.ts
 *
 * On a slow or busy machine, WPT_TIMEOUT_MULTIPLIER=3 stretches the time each
 * file is given.
 */

import {describe, expect, test} from "bun:test";
import {join} from "node:path";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {
	listTests,
	runTests,
	type Backend,
	type FileResult,
} from "../src/real/run.js";

interface Expectations {
	/** Subtests that pass, of those that report a result */
	summary: {passed: number; subtests: number};
	/** Per test id: a harness status other than OK, and subtests that do not pass */
	tests: Record<
		string,
		{harness?: FileResult["harness"]; subtests?: Record<string, string>}
	>;
}

const EXPECTATIONS_FILE = join(
	import.meta.dir,
	"expectations",
	"indexeddb.json",
);
const UPDATE = Boolean(import.meta.env.WPT_UPDATE_EXPECTATIONS);
const TEST_TIMEOUT = 15 * 60 * 1000;

/** What a run would write to the expectations file. */
function summarize(results: Record<string, FileResult>): Expectations {
	const expectations: Expectations = {
		summary: {passed: 0, subtests: 0},
		tests: {},
	};
	for (const [id, result] of Object.entries(results)) {
		const failing: Record<string, string> = {};
		for (const [name, subtest] of Object.entries(result.subtests)) {
			expectations.summary.subtests++;
			if (subtest.status === "PASS") expectations.summary.passed++;
			else failing[name] = subtest.status;
		}
		const entry: Expectations["tests"][string] = {};
		if (result.harness !== "OK") entry.harness = result.harness;
		if (Object.keys(failing).length > 0) entry.subtests = failing;
		if (Object.keys(entry).length > 0) expectations.tests[id] = entry;
	}
	return expectations;
}

const ids = listTests("IndexedDB");
const expected: Expectations = existsSync(EXPECTATIONS_FILE)
	? JSON.parse(readFileSync(EXPECTATIONS_FILE, "utf8"))
	: {summary: {passed: 0, subtests: 0}, tests: {}};

for (const backend of ["memory", "sqlite"] as Backend[]) {
	// One run per backend, started on first use and shared by its tests
	let run: Promise<Record<string, FileResult>> | undefined;
	const results = () => (run ??= runTests(ids, backend));

	describe(`WPT IndexedDB (${backend})`, () => {
		if (UPDATE) {
			test(
				"write expectations",
				async () => {
					const actual = summarize(await results());
					if (backend === "memory") {
						writeFileSync(
							EXPECTATIONS_FILE,
							JSON.stringify(actual, null, "\t") + "\n",
						);
					} else {
						// Both backends share one file; they must agree
						expect(actual).toEqual(
							JSON.parse(readFileSync(EXPECTATIONS_FILE, "utf8")),
						);
					}
				},
				TEST_TIMEOUT,
			);
			return;
		}

		for (const id of ids) {
			test(
				id.replace(/^IndexedDB\//, ""),
				async () => {
					const result = (await results())[id];
					const actual = summarize({[id]: result}).tests[id] ?? {};
					const wanted = expected.tests[id] ?? {};
					// Messages for anything that newly fails, to make the diff useful
					const messages: Record<string, string | null> = {};
					for (const [name, subtest] of Object.entries(result.subtests)) {
						if (subtest.status !== "PASS" && !wanted.subtests?.[name]) {
							messages[name] = subtest.message;
						}
					}
					if (result.harness !== "OK" && wanted.harness !== result.harness) {
						messages["(harness)"] = result.message;
					}
					expect({...actual, messages}).toEqual({...wanted, messages: {}});
				},
				TEST_TIMEOUT,
			);
		}

		test(
			"pass count matches the expectations file",
			async () => {
				expect(summarize(await results()).summary).toEqual(expected.summary);
			},
			TEST_TIMEOUT,
		);
	});
}
