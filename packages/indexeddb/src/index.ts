/**
 * @b9g/indexeddb - IndexedDB implementation for Shovel
 *
 * Provides a spec-compliant IndexedDB API backed by pluggable storage backends.
 */

export {IDBFactory} from "./internal/factory.js";
export {IDBDatabase} from "./internal/database.js";
export {IDBTransaction} from "./internal/transaction.js";
export {IDBObjectStore, IDBRecord} from "./internal/object-store.js";
export {IDBRequest, IDBOpenDBRequest} from "./internal/request.js";
export {IDBKeyRange} from "./internal/key-range.js";
export {IDBIndex} from "./internal/idb-index.js";
export {IDBCursor, IDBCursorWithValue} from "./internal/cursor.js";
export {IDBVersionChangeEvent} from "./internal/events.js";
export {
	encodeKey,
	decodeKey,
	compareKeys,
	validateKey,
	validateKeyPath,
} from "./internal/key.js";
export {MemoryBackend} from "./memory.js";
export type {
	IDBBackend,
	IDBBackendConnection,
	IDBBackendTransaction,
	IDBBackendCursor,
	IDBValueCodec,
} from "./internal/backend.js";
