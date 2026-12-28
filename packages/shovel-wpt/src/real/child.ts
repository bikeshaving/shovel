/**
 * Runs one Web Platform Tests file in this process, with the real
 * testharness.js, and prints one JSON line per subtest.
 *
 * Usage: bun child.ts <wpt root> <test path from the root> <target> [variant]
 *
 * A target is `<api>:<backend>`, such as `indexeddb:sqlite` or `fs:node`; the
 * api names a module in ./targets that installs the implementation under test.
 *
 * The file is loaded the way a browser loads a classic script: testharness.js
 * first, then the scripts named in `// META: script=` lines, then the test.
 * Nothing in the test or the harness is rewritten.
 */

import "./host.js";

import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {runInThisContext} from "node:vm";

import {isServed, ORIGIN, readServed, serve} from "./server.js";

const [root, testPath, target, variant = ""] = process.argv.slice(2);
const [api, backend = ""] = target.split(":");

function emit(record: Record<string, unknown>): void {
	process.stdout.write(`\u0000WPT${JSON.stringify(record)}\n`);
}

// ---------------------------------------------------------------------------
// What a worker global has and this runtime lacks
// ---------------------------------------------------------------------------

const url = new URL(`${ORIGIN}/${testPath}${variant}`);
const globals = globalThis as any;
globals.self = globalThis;
globals.location = url;

// A worker resolves relative URLs against its own; this runtime has no base
// URL, so `fetch("/interfaces/IndexedDB.idl")` and `new Request("./a.txt")`
// would both throw. Requests for the WPT server's hosts are answered from the
// checkout (see server.ts); the rest go to the network as usual.
const NativeRequest = globals.Request as typeof Request;

function resolve(input: unknown): unknown {
	if (typeof input !== "string" || !URL.canParse(input, url)) return input;
	return new URL(input, url).href;
}

globals.Request = class Request extends NativeRequest {
	constructor(input: RequestInfo | URL, init?: RequestInit) {
		super(resolve(input) as RequestInfo, init);
	}

	static [Symbol.hasInstance](value: unknown): boolean {
		return Function.prototype[Symbol.hasInstance].call(NativeRequest, value);
	}
};
const nativeFetch = globals.fetch as typeof fetch;
globals.fetch = async (input: any, init?: any) => {
	const request = new NativeRequest(resolve(input) as RequestInfo, init);
	if (isServed(new URL(request.url))) {
		// The one thing a network fetch does that matters here: give up on abort
		request.signal.throwIfAborted();
		const response = await serve(root, request);
		request.signal.throwIfAborted();
		return response;
	}
	return nativeFetch(request);
};

// ---------------------------------------------------------------------------
// The implementation under test
// ---------------------------------------------------------------------------

type TargetModule = {install(backend: string): Promise<void>};
const TARGETS: Record<string, () => Promise<TargetModule>> = {
	indexeddb: () => import("./targets/indexeddb.js"),
	fs: () => import("./targets/fs.js"),
	cache: () => import("./targets/cache.js"),
	url: () => import("./targets/url.js"),
	broadcastchannel: () => import("./targets/broadcastchannel.js"),
};
await (await TARGETS[api]()).install(backend);

// ---------------------------------------------------------------------------
// Load and run
// ---------------------------------------------------------------------------

function load(path: string): void {
	const served = path.startsWith("/") ? path : `/${path}`;
	runInThisContext(readServed(root, served), {filename: join(root, path)});
}

function metaScripts(path: string): string[] {
	const scripts: string[] = [];
	for (const line of readFileSync(join(root, path), "utf8").split("\n")) {
		const match = /^\/\/ META: script=(.+)$/.exec(line.trim());
		if (!match) continue;
		const script = match[1].trim();
		scripts.push(script.startsWith("/") ? script : join(dirname(path), script));
	}
	return scripts;
}

const STATUS = ["PASS", "FAIL", "TIMEOUT", "NOTRUN", "PRECONDITION_FAILED"];
const HARNESS_STATUS = ["OK", "ERROR", "TIMEOUT", "PRECONDITION_FAILED"];

load("resources/testharness.js");

globals.add_result_callback((test: any) => {
	emit({
		subtest: test.name,
		status: STATUS[test.status] ?? String(test.status),
		message: test.message ?? null,
	});
});
globals.add_completion_callback((_tests: any, status: any) => {
	emit({
		harness: HARNESS_STATUS[status.status] ?? String(status.status),
		message: status.message ?? null,
	});
	// Open connections and timers would keep the process alive
	process.exit(0);
});

try {
	for (const script of metaScripts(testPath)) load(script);
	load(testPath);
} catch (error: any) {
	emit({harness: "ERROR", message: `load: ${error?.stack ?? error}`});
	process.exit(0);
}
