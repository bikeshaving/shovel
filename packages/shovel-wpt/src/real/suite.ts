/**
 * Defines the bun:test tests for one api's Web Platform Tests.
 *
 * Every `.any.js` file in the api's WPT directory runs, unmodified, in a
 * process of its own (child.ts). Nothing is skipped. What does not pass is
 * written down in an expectations file under test/expectations, and a test
 * fails when a result differs from that file in either direction, so the file
 * is always the true list of what is missing.
 *
 * After fixing something, or updating the WPT checkout, regenerate them:
 *
 *   WPT_UPDATE_EXPECTATIONS=1 bun test packages/shovel-wpt/test/<api>-wpt.test.ts
 *
 * On a slow or busy machine, WPT_TIMEOUT_MULTIPLIER=3 stretches the time each
 * file is given.
 */

import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";

import {describe, expect, test} from "bun:test";

import {
	DIRECTORIES,
	type FileResult,
	listTests,
	runTests,
	type Target,
} from "./run.js";

interface Expectations {
	/** Subtests that pass, of those that report a result */
	summary: {passed: number; subtests: number};

	/** Per test id: a harness status other than OK, and subtests that do not pass */
	tests: Record<
		string,
		{harness?: FileResult["harness"]; subtests?: Record<string, string>}
	>;
}

const EXPECTATIONS = join(import.meta.dir, "../../test/expectations");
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

/**
 * Run an api's tests against each target. `targets` maps a target to its
 * expectations file; targets that name the same file must behave identically.
 */
export function defineSuite(
	title: string,
	targets: Partial<Record<Target, string>>,
): void {
	const written = new Set<string>();
	for (const [target, name] of Object.entries(targets) as Array<[
		Target,
		string,
	]>) {
		const api = target.split(":")[0] as keyof typeof DIRECTORIES;
		const directory = DIRECTORIES[api];
		const ids = listTests(directory);
		const file = join(EXPECTATIONS, name);
		const expected: Expectations = existsSync(file)
			? JSON.parse(readFileSync(file, "utf8"))
			: {summary: {passed: 0, subtests: 0}, tests: {}};
		// The first target to name a file writes it; the rest must agree with it
		const writes = !written.has(file);
		written.add(file);

		// One run per target, started on first use and shared by its tests
		let run: Promise<Record<string, FileResult>> | undefined;
		const results = () => (run ??= runTests(ids, target));

		describe(`WPT ${title} (${target.split(":")[1]})`, () => {
			if (UPDATE) {
				test(
					"write expectations",
					async () => {
						const actual = summarize(await results());
						if (writes) {
							writeFileSync(file, JSON.stringify(actual, null, "\t") + "\n");
						} else {
							expect(actual).toEqual(JSON.parse(readFileSync(file, "utf8")));
						}
					},
					TEST_TIMEOUT,
				);
				return;
			}

			for (const id of ids) {
				test(
					id.slice(directory.length + 1),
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
}
