/** Shovel's IndexedDB, on the memory or the SQLite backend. */

import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import * as IDB from "../../../../indexeddb/src/index.js";
import {expose} from "../expose.js";

export async function install(backendName: string): Promise<void> {
	let backend: IDB.IDBBackend;
	if (backendName === "sqlite") {
		const {SQLiteBackend} = await import("../../../../indexeddb/src/sqlite.js");
		backend = new SQLiteBackend(mkdtempSync(join(tmpdir(), "wpt-idb-")));
	} else {
		backend = new IDB.MemoryBackend();
	}

	expose("indexedDB", new IDB.IDBFactory(backend));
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
		expose(name, (IDB as Record<string, unknown>)[name]);
	}
}
