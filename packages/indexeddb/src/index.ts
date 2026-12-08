/**
 * @b9g/indexeddb - IndexedDB implementation for Shovel
 *
 * Provides a spec-compliant IndexedDB API backed by pluggable storage backends.
 */

import {IDBFactory as IDBFactoryClass} from "./internal/factory.js";
import {IDBDatabase as IDBDatabaseClass} from "./internal/database.js";
import {IDBTransaction as IDBTransactionClass} from "./internal/transaction.js";
import {
	IDBObjectStore as IDBObjectStoreClass,
	IDBRecord as IDBRecordClass,
} from "./internal/object-store.js";
import {
	IDBRequest as IDBRequestClass,
	IDBOpenDBRequest as IDBOpenDBRequestClass,
} from "./internal/request.js";
import {IDBKeyRange as IDBKeyRangeClass} from "./internal/key-range.js";
import {IDBIndex as IDBIndexClass} from "./internal/idb-index.js";
import {
	IDBCursor as IDBCursorClass,
	IDBCursorWithValue as IDBCursorWithValueClass,
} from "./internal/cursor.js";
import {IDBVersionChangeEvent as IDBVersionChangeEventClass} from "./internal/events.js";
import {defineInterface} from "./internal/interfaces.js";
import type {IDBBackend} from "./internal/backend.js";

// The public interface objects. See internal/interfaces.ts for what they add.

/**
 * `new IDBFactory(backend)` is this package's entry point. Browsers have no
 * such constructor, so anything else is an illegal constructor call.
 */
export const IDBFactory = defineInterface(IDBFactoryClass, "IDBFactory", {
	lengths: {open: 1},
	construct(args) {
		const backend = args[0] as IDBBackend | undefined;
		if (!backend || typeof backend.open !== "function") {
			throw new TypeError("Illegal constructor");
		}
		return new IDBFactoryClass(backend);
	},
});
export type IDBFactory = IDBFactoryClass;

export const IDBRequest = defineInterface(IDBRequestClass, "IDBRequest", {
	eventTarget: true,
});
export type IDBRequest = IDBRequestClass;

export const IDBOpenDBRequest = defineInterface(
	IDBOpenDBRequestClass,
	"IDBOpenDBRequest",
	{parent: IDBRequest},
);
export type IDBOpenDBRequest = IDBOpenDBRequestClass;

export const IDBDatabase = defineInterface(IDBDatabaseClass, "IDBDatabase", {
	eventTarget: true,
	lengths: {createObjectStore: 1},
});
export type IDBDatabase = IDBDatabaseClass;

export const IDBTransaction = defineInterface(
	IDBTransactionClass,
	"IDBTransaction",
	{eventTarget: true},
);
export type IDBTransaction = IDBTransactionClass;

/** Operations of a store or index whose arguments are all optional */
const OPTIONAL_QUERY = {
	getAll: 0,
	getAllKeys: 0,
	getAllRecords: 0,
	count: 0,
	openCursor: 0,
	openKeyCursor: 0,
};

export const IDBObjectStore = defineInterface(
	IDBObjectStoreClass,
	"IDBObjectStore",
	{lengths: {...OPTIONAL_QUERY, put: 1, add: 1, createIndex: 2}},
);
export type IDBObjectStore = IDBObjectStoreClass;

export const IDBRecord = defineInterface(IDBRecordClass, "IDBRecord");
export type IDBRecord = IDBRecordClass;

export const IDBIndex = defineInterface(IDBIndexClass, "IDBIndex", {
	lengths: OPTIONAL_QUERY,
});
export type IDBIndex = IDBIndexClass;

export const IDBKeyRange = defineInterface(IDBKeyRangeClass, "IDBKeyRange");
export type IDBKeyRange = IDBKeyRangeClass;

export const IDBCursor = defineInterface(IDBCursorClass, "IDBCursor", {
	lengths: {continue: 0},
});
export type IDBCursor = IDBCursorClass;

export const IDBCursorWithValue = defineInterface(
	IDBCursorWithValueClass,
	"IDBCursorWithValue",
	{parent: IDBCursor},
);
export type IDBCursorWithValue = IDBCursorWithValueClass;

export const IDBVersionChangeEvent = defineInterface(
	IDBVersionChangeEventClass,
	"IDBVersionChangeEvent",
	{
		parent: Event,
		construct(args) {
			if (args.length === 0) {
				throw new TypeError(
					"Failed to construct 'IDBVersionChangeEvent': 1 argument required, but only 0 present.",
				);
			}
			return new IDBVersionChangeEventClass(
				String(args[0]),
				args[1] as ConstructorParameters<typeof IDBVersionChangeEventClass>[1],
			);
		},
	},
);
export type IDBVersionChangeEvent = IDBVersionChangeEventClass;
// Web IDL: the constructor takes one required argument
Object.defineProperty(IDBVersionChangeEvent, "length", {
	value: 1,
	configurable: true,
});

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
