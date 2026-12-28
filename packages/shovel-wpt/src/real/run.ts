/**
 * Runs Web Platform Tests files against Shovel's implementations with the
 * real testharness.js, one process per file (see child.ts).
 */

import {readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";

export const WPT_ROOT = join(import.meta.dir, "../../wpt");
const CHILD = join(import.meta.dir, "child.ts");

/** `<api>:<backend>`: which implementation a file runs against */
export type Target =
	"indexeddb:memory" |
	"indexeddb:sqlite" |
	"fs:memory" |
	"fs:node" |
	"cache:memory" |
	"url:js" |
	"broadcastchannel:local";

/** Where each api's tests live in the WPT checkout */
export const DIRECTORIES = {
	indexeddb: "IndexedDB",
	fs: "fs",
	cache: "service-workers/cache-storage",
	url: "url",
	broadcastchannel: "webmessaging/broadcastchannel",
} as const;

export interface SubtestResult {
	status: "PASS" | "FAIL" | "TIMEOUT" | "NOTRUN" | "PRECONDITION_FAILED";
	message: string | null;
}

export interface FileResult {
	/** OK when the file ran to completion, whatever its subtests did */
	harness: "OK" | "ERROR" | "TIMEOUT" | "PRECONDITION_FAILED" | "CRASH";
	message: string | null;
	subtests: Record<string, SubtestResult>;
}

/** Test ids for a directory: one per `.any.js` file and variant. */
export function listTests(directory: string): string[] {
	const ids: string[] = [];
	for (const name of readdirSync(join(WPT_ROOT, directory)).sort()) {
		if (!name.endsWith(".any.js")) continue;
		const path = `${directory}/${name}`;
		const variants = meta(path, "variant");
		if (variants.length === 0) ids.push(path);
		for (const variant of variants) ids.push(path + variant);
	}
	return ids;
}

function meta(path: string, key: string): string[] {
	const values: string[] = [];
	for (const line of readFileSync(join(WPT_ROOT, path), "utf8").split("\n")) {
		const match = /^\/\/ META: (\w+)=(.*)$/.exec(line.trim());
		if (match && match[1] === key) values.push(match[2].trim());
	}
	return values;
}

/**
 * wptrunner gives a file 10 seconds, or 60 with `META: timeout=long`.
 * WPT_TIMEOUT_MULTIPLIER stretches both for a slow or busy machine.
 */
function timeoutFor(path: string): number {
	const multiplier = Number(import.meta.env.WPT_TIMEOUT_MULTIPLIER ?? 1);
	const seconds = meta(path, "timeout").includes("long") ? 60 : 10;
	return seconds * 1000 * multiplier;
}

export async function runTest(id: string, target: Target): Promise<FileResult> {
	const query = id.indexOf("?");
	const path = query === -1 ? id : id.slice(0, query);
	const variant = query === -1 ? "" : id.slice(query);
	const child = Bun.spawn(
		["bun", CHILD, WPT_ROOT, path, target, variant],
		{stdout: "pipe", stderr: "pipe"},
	);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, timeoutFor(path));
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(timer);

	const result: FileResult = {harness: "CRASH", message: null, subtests: {}};
	let completed = false;
	for (const line of stdout.split("\n")) {
		if (!line.startsWith("\u0000WPT")) continue;
		const record = JSON.parse(line.slice(4));
		if ("subtest" in record) {
			result.subtests[record.subtest] = {
				status: record.status,
				message: record.message,
			};
		} else {
			completed = true;
			result.harness = record.harness;
			result.message = record.message;
		}
	}
	if (!completed) {
		result.harness = timedOut ? "TIMEOUT" : "CRASH";
		result.message = timedOut
			? "the file did not finish in time"
			: stderr.trim().split("\n").slice(0, 4).join("\n") || "no output";
	}
	return result;
}

/** Run many tests, a few at a time, keeping results in the order given. */
export async function runTests(
	ids: string[],
	target: Target,
	concurrency = 4,
): Promise<Record<string, FileResult>> {
	const results: Record<string, FileResult> = {};
	let next = 0;

	async function worker(): Promise<void> {
		while (next < ids.length) {
			const id = ids[next++];
			results[id] = await runTest(id, target);
		}
	}

	await Promise.all(Array.from({length: concurrency}, worker));
	return Object.fromEntries(ids.map((id) => [id, results[id]]));
}

if (import.meta.main) {
	const [target = "indexeddb:memory", out] = process.argv.slice(2) as [
		Target,
		string?,
	];
	const api = target.split(":")[0] as keyof typeof DIRECTORIES;
	const results = await runTests(listTests(DIRECTORIES[api]), target);
	let pass = 0;
	let total = 0;
	const harness: Record<string, number> = {};
	for (const result of Object.values(results)) {
		harness[result.harness] = (harness[result.harness] ?? 0) + 1;
		for (const subtest of Object.values(result.subtests)) {
			total++;
			if (subtest.status === "PASS") pass++;
		}
	}
	if (out) await Bun.write(out, JSON.stringify(results, null, "\t"));
	process.stdout.write(
		JSON.stringify({files: Object.keys(results).length, harness, pass, total}) +
			"\n",
	);
}
