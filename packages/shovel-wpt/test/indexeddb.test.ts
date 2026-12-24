/**
 * IndexedDB WPT tests against MemoryBackend
 *
 * Runs the WPT-style IndexedDB test suite against the in-memory backend.
 */

import {
	IDBFactory,
	IDBKeyRange,
	MemoryBackend,
} from "../../indexeddb/src/index.js";
import {runIndexedDBTests} from "../src/runners/indexeddb.js";

runIndexedDBTests("MemoryBackend", {
	createFactory: () => new IDBFactory(new MemoryBackend()),
	IDBKeyRange,
});
