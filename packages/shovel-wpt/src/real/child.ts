/**
 * Runs one Web Platform Tests file in this process, with the real
 * testharness.js, and prints one JSON line per subtest.
 *
 * Usage: bun child.ts <wpt root> <test path from the root> <backend> [variant]
 *
 * The file is loaded the way a browser loads a classic script: testharness.js
 * first, then the scripts named in `// META: script=` lines, then the test.
 * Nothing in the test or the harness is rewritten.
 */

import {runInThisContext} from "node:vm";
import {readFileSync, mkdtempSync} from "node:fs";
import {join, dirname} from "node:path";
import {tmpdir} from "node:os";
import * as idb from "../../../indexeddb/src/index.js";
import "./host.js";

const [root, testPath, backendName, variant = ""] = process.argv.slice(2);

function emit(record: Record<string, unknown>): void {
	process.stdout.write(`\u0000WPT${JSON.stringify(record)}\n`);
}

// ---------------------------------------------------------------------------
// The implementation under test
// ---------------------------------------------------------------------------

let backend: idb.IDBBackend;
if (backendName === "sqlite") {
	const {SQLiteBackend} = await import("../../../indexeddb/src/sqlite.js");
	backend = new SQLiteBackend(mkdtempSync(join(tmpdir(), "wpt-idb-")));
} else {
	backend = new idb.MemoryBackend();
}

function expose(name: string, value: unknown): void {
	// Interface objects and `indexedDB` are non-enumerable in browsers
	Object.defineProperty(globalThis, name, {
		value,
		writable: true,
		configurable: true,
		enumerable: false,
	});
}

expose("indexedDB", new idb.IDBFactory(backend));
for (const name of [
	"IDBCursor",
	"IDBCursorWithValue",
	"IDBDatabase",
	"IDBFactory",
	"IDBIndex",
	"IDBKeyRange",
	"IDBObjectStore",
	"IDBOpenDBRequest",
	"IDBRecord",
	"IDBRequest",
	"IDBTransaction",
	"IDBVersionChangeEvent",
]) {
	expose(name, (idb as Record<string, unknown>)[name]);
}

// ---------------------------------------------------------------------------
// What a worker global has and this runtime lacks
// ---------------------------------------------------------------------------

const url = new URL(`https://web-platform.test/${testPath}${variant}`);
const globals = globalThis as any;
globals.self = globalThis;
globals.location = url;
// `fetch("/interfaces/IndexedDB.idl")` and the like read from the checkout
const nativeFetch = globals.fetch;
globals.fetch = async (input: any, init?: any) => {
	if (typeof input === "string" && input.startsWith("/")) {
		return new Response(readFileSync(join(root, input)));
	}
	return nativeFetch(input, init);
};

// ---------------------------------------------------------------------------
// Load and run
// ---------------------------------------------------------------------------

/** Paths the WPT server routes somewhere other than the file of that name */
const ROUTES: Record<string, string> = {
	"/resources/WebIDLParser.js": "/resources/webidl2/lib/webidl2.js",
};

function load(path: string): void {
	const file = join(root, ROUTES[path] ?? path);
	runInThisContext(readFileSync(file, "utf8"), {filename: file});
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
