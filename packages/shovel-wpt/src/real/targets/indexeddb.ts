/** Shovel's IndexedDB, on the memory or the SQLite backend. */

import {mkdtempSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import * as idb from "../../../../indexeddb/src/index.js";
import {expose} from "../expose.js";

export async function install(backendName: string): Promise<void> {
	let backend: idb.IDBBackend;
	if (backendName === "sqlite") {
		const {SQLiteBackend} = await import("../../../../indexeddb/src/sqlite.js");
		backend = new SQLiteBackend(mkdtempSync(join(tmpdir(), "wpt-idb-")));
	} else {
		backend = new idb.MemoryBackend();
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
}
