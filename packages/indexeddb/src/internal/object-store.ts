/**
 * IDBObjectStore implementation.
 */

import {assertBrand} from "./brand.js";
import {IDBCursor, IDBCursorWithValue} from "./cursor.js";
import {
	DataError,
	InvalidStateError,
	ReadOnlyError,
	TransactionInactiveError,
} from "./errors.js";
import {IDBIndex} from "./idb-index.js";
import {IDBKeyRange} from "./key-range.js";
import {
	decodeKey,
	encodeKey,
	extractKeyFromValue,
	extractRawValueAtKeyPath,
	injectKeyIntoValue,
	validateKey,
	validateKeyPath,
} from "./key.js";
import {IDBRequest} from "./request.js";
import {
	kAbortWithError,
	kActive,
	kBackendTx,
	kCodec,
	kConnection,
	kDeleted,
	kExecuteRequest,
	kFinished,
	kHoldOpen,
	kIndexInstances,
	kIndexNames,
	kRefreshStoreNames,
	kRelease,
	kRenameStoreInCache,
	kRevertName,
	kScope,
	kSetSource,
	kToSpec,
} from "./symbols.js";
import type {IDBTransaction} from "./transaction.js";
import {makeDOMStringList} from "./types.js";
import type {KeyRangeSpec, ObjectStoreMeta, StoredValue} from "./types.js";

/**
 * Web IDL [EnforceRange] unsigned long validation for count parameters.
 */
function enforceRangeCount(count: unknown): void {
	const n = Number(count);
	if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) {
		throw new TypeError(
			"The count parameter is not a valid unsigned long value.",
		);
	}
}

/**
 * Normalize a getAll/getAllKeys count. Per WebIDL `[EnforceRange] unsigned
 * long`, `null`, `"0"`, and `0` all convert to 0, which the getAll algorithm
 * treats as "retrieve all" — so they must become undefined (no limit), not a
 * literal 0 that truncates. Finite non-zero values pass through as numbers;
 * anything else is returned as-is so enforceRangeCount() rejects it.
 */
export function normalizeGetAllCount(cnt: unknown): number | undefined {
	if (cnt === undefined) return undefined;
	const n = Number(cnt);
	// Pass non-finite through so enforceRangeCount() rejects it.
	if (!Number.isFinite(n)) return cnt as number;
	// WebIDL [EnforceRange] unsigned long truncates toward zero (1.5 → 1);
	// 0 (and null/"0") means "retrieve all" → no limit.
	const t = Math.trunc(n);
	return t === 0 ? undefined : t;
}

const kKey = Symbol("key");
const kPrimaryKey = Symbol("primaryKey");
const kValue = Symbol("value");

export interface IDBRecord {
	[kKey]: any;
	[kPrimaryKey]: any;
	[kValue]: any;
}

/**
 * Parse getAll/getAllKeys arguments: supports both (query, count) and ({query, count}).
 */
/**
 * IDBRecord — returned by getAllRecords().
 */
export class IDBRecord {
	constructor(key: any, primaryKey: any, value: any) {
		this[kKey] = key;
		this[kPrimaryKey] = primaryKey;
		this[kValue] = value;
	}

	get key(): any {
		assertBrand(this, kKey);
		return this[kKey];
	}

	get primaryKey(): any {
		assertBrand(this, kKey);
		return this[kPrimaryKey];
	}

	get value(): any {
		assertBrand(this, kKey);
		return this[kValue];
	}

	get [Symbol.toStringTag](): string {
		return "IDBRecord";
	}
}

function makeIDBRecord(key: any, primaryKey: any, value: any): IDBRecord {
	return new IDBRecord(key, primaryKey, value);
}

function parseGetAllArgs(
	queryOrOptions?: any,
	countArg?: number,
): {
	query: any;
	count: number | undefined;
	direction: IDBCursorDirection | undefined;
} {
	// Detect options dictionary: plain objects (not Date, Array, IDBKeyRange, etc.)
	if (
		queryOrOptions != null &&
		typeof queryOrOptions === "object" &&
		Object.getPrototypeOf(queryOrOptions) === Object.prototype
	) {
		return {
			query: queryOrOptions.query ?? null,
			count: normalizeGetAllCount(queryOrOptions.count),
			direction: queryOrOptions.direction,
		};
	}
	return {
		query: queryOrOptions,
		count: normalizeGetAllCount(countArg),
		direction: undefined,
	};
}

const kAutoIncrement = Symbol("autoIncrement");
const kName = Symbol("name");
const kTransaction = Symbol("transaction");
const kKeyPath = Symbol("keyPath");
const kKeyPathCache = Symbol("keyPathCache");

export interface IDBObjectStore {
	[kAutoIncrement]: boolean;
	[kName]: string;
	[kTransaction]: IDBTransaction;
	[kKeyPath]: string | string[] | null;
	[kKeyPathCache]: string[] | null;
}

export class IDBObjectStore {
	readonly [kIndexNames]!: string[];
	[kDeleted]!: boolean;

	/** @internal - track IDBIndex instances for marking as deleted */
	[kIndexInstances]!: IDBIndex[];

	constructor(transaction: IDBTransaction, meta: ObjectStoreMeta) {
		this[kIndexNames] = [];
		this[kDeleted] = false;
		this[kIndexInstances] = [];
		this[kTransaction] = transaction;
		this[kKeyPath] = meta.keyPath;
		this[kKeyPathCache] = null;
		this[kName] = meta.name;
		this[kAutoIncrement] = meta.autoIncrement;
	}

	get [Symbol.toStringTag](): string {
		return "IDBObjectStore";
	}

	get name(): string {
		assertBrand(this, kTransaction);
		return this[kName];
	}

	set name(newName: string) {
		assertBrand(this, kTransaction);
		// Web IDL: DOMString setter stringifies the value
		newName = String(newName);
		// Spec: renaming is only allowed during versionchange transactions
		if (this[kTransaction].mode !== "versionchange") {
			throw InvalidStateError(
				"Object store name can only be changed during a versionchange transaction",
			);
		}
		if (!this[kTransaction][kActive]) {
			throw TransactionInactiveError("Transaction is not active");
		}
		if (this[kDeleted]) {
			throw InvalidStateError("Object store has been deleted");
		}
		const oldName = this[kName];
		if (newName === oldName) return;
		// Spec: ConstraintError if a store with the new name already exists
		const db = this[kTransaction].db;
		if (db.objectStoreNames.contains(newName)) {
			throw new DOMException(
				`Object store "${newName}" already exists`,
				"ConstraintError",
			);
		}
		// Rename in backend
		this[kTransaction][kBackendTx].renameObjectStore(oldName, newName);
		this[kName] = newName;
		// Update transaction scope
		const scopeIdx = this[kTransaction][kScope].indexOf(oldName);
		if (scopeIdx >= 0) {
			this[kTransaction][kScope][scopeIdx] = newName;
		}
		// Update transaction's store cache and record for abort reversion
		this[kTransaction][kRenameStoreInCache](oldName, newName, this);
		// Refresh database store names
		db[kRefreshStoreNames]();
	}

	get keyPath(): string | string[] | null {
		assertBrand(this, kTransaction);
		// Spec: return same array instance on repeated access
		if (Array.isArray(this[kKeyPath])) {
			if (!this[kKeyPathCache]) {
				this[kKeyPathCache] = [...this[kKeyPath]];
			}
			return this[kKeyPathCache];
		}
		return this[kKeyPath];
	}

	get autoIncrement(): boolean {
		assertBrand(this, kTransaction);
		return this[kAutoIncrement];
	}

	get indexNames(): DOMStringList {
		return makeDOMStringList(this[kIndexNames]);
	}

	get transaction(): IDBTransaction {
		assertBrand(this, kTransaction);
		return this[kTransaction];
	}

	/**
	 * Add a record (fails if key already exists).
	 */
	add(value: any, key?: IDBValidKey): IDBRequest {
		assertBrand(this, kTransaction);
		checkWritable(this);
		// Spec: transaction is inactive during structured clone
		this[kTransaction][kActive] = false;
		let clone: any;
		try {
			clone = structuredClone(value);
		} finally {
			this[kTransaction][kActive] = true;
		}
		validateKeyInput(this, clone, key);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			// A failed insert must have NO side effects — including advancing
			// the key generator (a generated key is "given back" when the store
			// step throws, e.g. a unique-index ConstraintError). Save the
			// generator before prepareRecord generates the key, restore on
			// failure. WPT request-event-ordering exercises exactly this.
			const savedAutoInc = tx.getAutoIncrementCurrent(this.name);
			const {encodedKey, encodedValue} = prepareRecord(this, clone, key, tx);
			try {
				tx.add(this.name, encodedKey, encodedValue);
			} catch (e) {
				if (savedAutoInc !== undefined) {
					tx.setAutoIncrementCurrent(this.name, savedAutoInc);
				}
				throw e;
			}
			return decodeKey(encodedKey);
		});
	}

	/**
	 * Put a record (overwrites if key exists).
	 */
	put(value: any, key?: IDBValidKey): IDBRequest {
		assertBrand(this, kTransaction);
		checkWritable(this);
		// Spec: transaction is inactive during structured clone
		this[kTransaction][kActive] = false;
		let clone: any;
		try {
			clone = structuredClone(value);
		} finally {
			this[kTransaction][kActive] = true;
		}
		validateKeyInput(this, clone, key);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			// A failed insert must have NO side effects — restore the key
			// generator if the store step throws (see add() above).
			const savedAutoInc = tx.getAutoIncrementCurrent(this.name);
			const {encodedKey, encodedValue} = prepareRecord(this, clone, key, tx);
			try {
				tx.put(this.name, encodedKey, encodedValue);
			} catch (e) {
				if (savedAutoInc !== undefined) {
					tx.setAutoIncrementCurrent(this.name, savedAutoInc);
				}
				throw e;
			}
			return decodeKey(encodedKey);
		});
	}

	/**
	 * Get a record by key.
	 */
	get(query: IDBValidKey | IDBKeyRange): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		// Validate key synchronously (throws DataError for invalid keys)
		if (!(query instanceof IDBKeyRange)) {
			validateKey(query);
		}
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (query instanceof IDBKeyRange) {
				const results = tx.getAll(this.name, query[kToSpec](), 1);
				return results.length > 0
					? this[kTransaction][kCodec].decode(results[0].value)
					: undefined;
			}
			const encoded = encodeKey(validateKey(query));
			const record = tx.get(this.name, encoded);
			return record
				? this[kTransaction][kCodec].decode(record.value)
				: undefined;
		});
	}

	/**
	 * Get a key by query.
	 */
	getKey(query: IDBValidKey | IDBKeyRange): IDBRequest {
		assertBrand(this, kTransaction);
		if (arguments.length === 0) {
			throw new TypeError(
				"Failed to execute 'getKey' on 'IDBObjectStore': 1 argument required.",
			);
		}
		checkActive(this);
		if (!(query instanceof IDBKeyRange)) {
			validateKey(query);
		}
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (query instanceof IDBKeyRange) {
				const keys = tx.getAllKeys(this.name, query[kToSpec](), 1);
				return keys.length > 0 ? decodeKey(keys[0]) : undefined;
			}
			const encoded = encodeKey(validateKey(query));
			const record = tx.get(this.name, encoded);
			return record ? decodeKey(record.key) : undefined;
		});
	}

	/**
	 * Get all records matching a query.
	 * Accepts (query, count) or ({query, count}) options dictionary.
	 */
	getAll(queryOrOptions?: any, count?: number): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const {query, count: cnt, direction} = parseGetAllArgs(
			queryOrOptions,
			count,
		);
		if (cnt !== undefined) enforceRangeCount(cnt);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (direction && direction !== "next" && direction !== "nextunique") {
				// Use cursor for reverse directions
				const results: any[] = [];
				const cursor = tx.openCursor(this.name, range, direction);
				if (cursor) {
					do {
						results.push(this[kTransaction][kCodec].decode(cursor.value));
						if (cnt !== undefined && results.length >= cnt) break;
					} while (cursor.continue());
				}
				return results;
			}
			const records = tx.getAll(this.name, range, cnt);
			return records.map((r) => this[kTransaction][kCodec].decode(r.value));
		});
	}

	/**
	 * Get all keys matching a query.
	 * Accepts (query, count) or ({query, count}) options dictionary.
	 */
	getAllKeys(queryOrOptions?: any, count?: number): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const {query, count: cnt, direction} = parseGetAllArgs(
			queryOrOptions,
			count,
		);
		if (cnt !== undefined) enforceRangeCount(cnt);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (direction && direction !== "next" && direction !== "nextunique") {
				// Use cursor for reverse directions
				const results: any[] = [];
				const cursor = tx.openKeyCursor(this.name, range, direction);
				if (cursor) {
					do {
						results.push(decodeKey(cursor.key));
						if (cnt !== undefined && results.length >= cnt) break;
					} while (cursor.continue());
				}
				return results;
			}
			const keys = tx.getAllKeys(this.name, range, cnt);
			return keys.map((k) => decodeKey(k));
		});
	}

	/**
	 * Get all records matching a query, returning IDBRecord objects.
	 */
	getAllRecords(options?: any): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const {query, count, direction} = parseGetAllArgs(options);
		if (count !== undefined) enforceRangeCount(count);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (direction && direction !== "next" && direction !== "nextunique") {
				// Use cursor for reverse directions
				const results: IDBRecord[] = [];
				const cursor = tx.openCursor(this.name, range, direction);
				if (cursor) {
					do {
						results.push(
							makeIDBRecord(
								decodeKey(cursor.key),
								decodeKey(cursor.key),
								this[kTransaction][kCodec].decode(cursor.value),
							),
						);
						if (count !== undefined && results.length >= count) break;
					} while (cursor.continue());
				}
				return results;
			}
			const records = tx.getAll(this.name, range, count);
			return records.map((r) =>
				makeIDBRecord(
					decodeKey(r.key),
					decodeKey(r.key),
					this[kTransaction][kCodec].decode(r.value),
				),
			);
		});
	}

	/**
	 * Delete record(s) by key or range.
	 */
	delete(query: IDBValidKey | IDBKeyRange): IDBRequest {
		assertBrand(this, kTransaction);
		checkWritable(this);
		const range = toDeleteRange(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			tx.delete(this.name, range);
			return undefined;
		});
	}

	/**
	 * Clear all records in the object store.
	 */
	clear(): IDBRequest {
		assertBrand(this, kTransaction);
		checkWritable(this);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			tx.clear(this.name);
			return undefined;
		});
	}

	/**
	 * Count records matching a query.
	 */
	count(query?: IDBValidKey | IDBKeyRange | null): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			return tx.count(this.name, range);
		});
	}

	/**
	 * Open a cursor over the object store.
	 */
	openCursor(
		query?: IDBValidKey | IDBKeyRange | null,
		direction?: IDBCursorDirection,
	): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			const cursor = tx.openCursor(this.name, range, direction as any);
			if (!cursor) return null;

			return wrapCursor(this, cursor, request, tx, direction);
		});
	}

	/**
	 * Open a key cursor over the object store.
	 */
	openKeyCursor(
		query?: IDBValidKey | IDBKeyRange | null,
		direction?: IDBCursorDirection,
	): IDBRequest {
		assertBrand(this, kTransaction);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			const cursor = tx.openKeyCursor(this.name, range, direction as any);
			if (!cursor) return null;

			return wrapKeyCursor(this, cursor, request, tx, direction);
		});
	}

	/**
	 * Create an index (versionchange transactions only).
	 */
	createIndex(
		rawName: string,
		keyPath: string | string[],
		options?: {unique?: boolean; multiEntry?: boolean},
	): any {
		assertBrand(this, kTransaction);
		// Web IDL: stringify the name
		const name = String(rawName);
		if (this[kDeleted]) {
			throw InvalidStateError("Object store has been deleted");
		}
		if (this[kTransaction].mode !== "versionchange") {
			throw InvalidStateError(
				"createIndex can only be called during a versionchange transaction",
			);
		}
		if (!this[kTransaction][kActive]) {
			throw TransactionInactiveError("Transaction is not active");
		}
		// Spec: ConstraintError if index name already exists (before keyPath validation)
		if (this[kIndexNames].includes(name)) {
			throw new DOMException(
				`Index "${name}" already exists on store "${this.name}"`,
				"ConstraintError",
			);
		}
		validateKeyPath(keyPath);
		// multiEntry and array keyPath are incompatible (spec: InvalidAccessError)
		if (options?.multiEntry && Array.isArray(keyPath)) {
			throw new DOMException(
				"multiEntry flag cannot be combined with an array keyPath",
				"InvalidAccessError",
			);
		}
		const meta = {
			name,
			storeName: this.name,
			keyPath,
			unique: options?.unique ?? false,
			multiEntry: options?.multiEntry ?? false,
		};
		try {
			this[kTransaction][kBackendTx].createIndex(meta);
		} catch (e: any) {
			// Spec: unique constraint violation during createIndex causes async abort.
			// createIndex returns the IDBIndex, and the transaction aborts asynchronously.
			if (e instanceof DOMException && e.name === "ConstraintError") {
				if (!this[kIndexNames].includes(name)) {
					this[kIndexNames].push(name);
				}
				const index = new IDBIndex(this[kTransaction], this.name, meta, this);
				this[kIndexInstances].push(index);
				const txn = this[kTransaction];
				// Hold transaction open so auto-commit doesn't race the deferred abort.
				// The abort fires as a macrotask (after pending request events).
				txn[kHoldOpen]();
				setTimeout(() => {
					txn[kAbortWithError](e);
					txn[kRelease]();
				});
				return index;
			}
			throw e;
		}
		if (!this[kIndexNames].includes(name)) {
			this[kIndexNames].push(name);
		}
		const index = new IDBIndex(this[kTransaction], this.name, meta, this);
		this[kIndexInstances].push(index);
		return index;
	}

	/**
	 * Delete an index (versionchange transactions only).
	 */
	deleteIndex(name: string): void {
		assertBrand(this, kTransaction);
		if (this[kDeleted]) {
			throw InvalidStateError("Object store has been deleted");
		}
		if (this[kTransaction].mode !== "versionchange") {
			throw InvalidStateError(
				"deleteIndex can only be called during a versionchange transaction",
			);
		}
		if (!this[kTransaction][kActive]) {
			throw TransactionInactiveError("Transaction is not active");
		}
		if (!this[kIndexNames].includes(name)) {
			throw new DOMException(
				`Index "${name}" not found on store "${this.name}"`,
				"NotFoundError",
			);
		}
		// Mark all existing index instances as deleted
		for (const inst of this[kIndexInstances]) {
			if (inst.name === name) {
				inst[kDeleted] = true;
			}
		}
		this[kTransaction][kBackendTx].deleteIndex(this.name, name);
		const idx = this[kIndexNames].indexOf(name);
		if (idx >= 0) {
			this[kIndexNames].splice(idx, 1);
		}
	}

	/**
	 * Get an index by name.
	 */
	index(name: string): IDBIndex {
		assertBrand(this, kTransaction);
		if (this[kDeleted]) {
			throw InvalidStateError("Object store has been deleted");
		}
		if (this[kTransaction][kFinished]) {
			throw InvalidStateError("Transaction has finished");
		}
		// Check if index exists in the indexNames list
		if (!this[kIndexNames].includes(name)) {
			throw new DOMException(
				`Index "${name}" not found on store "${this.name}"`,
				"NotFoundError",
			);
		}
		// Return cached instance if available (spec: same object identity)
		const existing = this[kIndexInstances].find((i) => i.name === name);
		if (existing) return existing;
		// Get index metadata from the backend
		const db = this[kTransaction].db;
		const dbMeta = db[kConnection].getMetadata();
		const indexes = dbMeta.indexes.get(this.name) || [];
		const indexMeta = indexes.find((i: any) => i.name === name);
		if (!indexMeta) {
			throw new DOMException(
				`Index "${name}" not found on store "${this.name}"`,
				"NotFoundError",
			);
		}
		const index = new IDBIndex(this[kTransaction], this.name, indexMeta, this);
		this[kIndexInstances].push(index);
		return index;
	}

	/** @internal - Revert name after transaction abort */
	[kRevertName](name: string): void {
		this[kName] = name;
	}
}

function checkActive(store: IDBObjectStore): void {
	if (store[kDeleted]) {
		throw InvalidStateError("Object store has been deleted");
	}
	if (!store[kTransaction][kActive]) {
		throw TransactionInactiveError("Transaction is not active");
	}
}

function checkWritable(store: IDBObjectStore): void {
	if (store[kDeleted]) {
		throw InvalidStateError("Object store has been deleted");
	}
	if (!store[kTransaction][kActive]) {
		throw TransactionInactiveError("Transaction is not active");
	}
	if (
		store[kTransaction].mode !== "readwrite" &&
		store[kTransaction].mode !== "versionchange"
	) {
		throw ReadOnlyError("Transaction is read-only");
	}
}

/**
 * Synchronous validation per IDB spec — must throw before creating request.
 * Checks: in-line key + explicit key conflict, key injection feasibility,
 * out-of-line key validity.
 * NOTE: `value` is expected to already be a structuredClone of the original.
 */
function validateKeyInput(
	store: IDBObjectStore,
	value: any,
	key?: IDBValidKey,
): void {
	if (store.keyPath !== null) {
		// In-line keys: providing an explicit key is always an error
		if (key !== undefined) {
			throw DataError("Cannot provide a key when object store has a keyPath");
		}
		if (store.autoIncrement) {
			// Spec: if a key generator is used, check the raw value at the key path.
			// - undefined → will auto-generate (check injection feasibility)
			// - valid key → will use it
			// - exists but not valid → DataError
			if (typeof store.keyPath === "string") {
				const rawValue = extractRawValueAtKeyPath(value, store.keyPath);
				if (rawValue !== undefined) {
					// Value exists at key path — must be a valid key
					validateKey(rawValue);
				} else {
					// Key not present — check if injection is possible per spec:
					// Walk the path; if any existing segment is a non-object primitive,
					// injection fails. Undefined/null segments are OK (will be created).
					const parts = store.keyPath.split(".");
					let current: any = value;
					if (current == null || typeof current !== "object") {
						throw DataError(
							`Cannot inject key at path "${store.keyPath}": value is not an object`,
						);
					}
					for (let i = 0; i < parts.length - 1; i++) {
						const next = current[parts[i]];
						if (next == null) break; // Will be created during injection
						if (typeof next !== "object") {
							throw DataError(
								`Cannot inject key at path "${store.keyPath}": "${parts[i]}" is not an object`,
							);
						}
						current = next;
					}
				}
			}
		} else {
			// No autoIncrement: key MUST be extractable
			extractKeyFromValue(value, store.keyPath);
		}
	} else {
		// Out-of-line keys
		if (key !== undefined) {
			validateKey(key);
		} else if (!store.autoIncrement) {
			// No key provided and no key generator
			throw DataError(
				"No key provided and object store has no keyPath or autoIncrement",
			);
		}
	}
}

/**
 * Prepare a record for storage.
 * NOTE: `value` is expected to already be a structuredClone of the original.
 */
function prepareRecord(
	store: IDBObjectStore,
	value: any,
	key: IDBValidKey | undefined,
	tx: any,
): {encodedKey: Uint8Array; encodedValue: StoredValue} {
	let resolvedKey: IDBValidKey;

	if (store.keyPath !== null) {
		// In-line keys
		if (key !== undefined) {
			throw DataError("Cannot provide a key when object store has a keyPath");
		}
		if (store.autoIncrement) {
			// Try to extract key from cloned value; if not present, generate one
			try {
				resolvedKey = extractKeyFromValue(value, store.keyPath);
				// Spec: update key generator if explicit key is numeric
				if (typeof resolvedKey === "number") {
					tx.maybeUpdateKeyGenerator(store.name, resolvedKey);
				}
			} catch (_error) {
				const nextKey = tx.nextAutoIncrementKey(store.name);
				resolvedKey = nextKey;
				// Inject into cloned value
				if (typeof store.keyPath === "string") {
					injectKeyIntoValue(value, store.keyPath, nextKey);
				}
			}
		} else {
			resolvedKey = extractKeyFromValue(value, store.keyPath);
		}
	} else {
		// Out-of-line keys
		if (key !== undefined) {
			resolvedKey = validateKey(key);
			// Spec: update key generator if explicit key is numeric
			if (store.autoIncrement && typeof resolvedKey === "number") {
				tx.maybeUpdateKeyGenerator(store.name, resolvedKey);
			}
		} else if (store.autoIncrement) {
			resolvedKey = tx.nextAutoIncrementKey(store.name);
		} else {
			throw DataError(
				"No key provided and object store has no keyPath or autoIncrement",
			);
		}
	}

	return {
		encodedKey: encodeKey(resolvedKey),
		encodedValue: store[kTransaction][kCodec].encode(value),
	};
}

function toRangeSpec(
	query: IDBValidKey | IDBKeyRange | null | undefined,
): KeyRangeSpec | undefined {
	if (query == null) return undefined;
	if (query instanceof IDBKeyRange) return query[kToSpec]();
	// Validate key synchronously — throws DataError for invalid keys
	const key = encodeKey(validateKey(query));
	return {lower: key, upper: key, lowerOpen: false, upperOpen: false};
}

function toDeleteRange(query: IDBValidKey | IDBKeyRange): KeyRangeSpec {
	if (query instanceof IDBKeyRange) return query[kToSpec]();
	const key = encodeKey(validateKey(query));
	return {lower: key, upper: key, lowerOpen: false, upperOpen: false};
}

function wrapCursor(
	store: IDBObjectStore,
	backendCursor: any,
	request: IDBRequest,
	_tx: any,
	cursorDirection: IDBCursorDirection = "next",
): IDBCursorWithValue {
	return new IDBCursorWithValue(
		backendCursor,
		request,
		store[kTransaction],
		store,
		cursorDirection,
	);
}

function wrapKeyCursor(
	store: IDBObjectStore,
	backendCursor: any,
	request: IDBRequest,
	_tx: any,
	cursorDirection: IDBCursorDirection = "next",
): IDBCursor {
	return new IDBCursor(
		backendCursor,
		request,
		store[kTransaction],
		store,
		cursorDirection,
	);
}
