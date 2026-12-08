/**
 * In-memory backend for IndexedDB.
 *
 * Stores everything in sorted arrays. Used for testing and as the default backend.
 *
 * Values are kept as structured clones, not bytes, so this backend needs
 * nothing beyond `structuredClone()` and loads in any JavaScript realm.
 */

import {
	compareKeys,
	encodeKey,
	validateKey,
	extractKeyFromValue,
} from "./internal/key.js";
import {ConstraintError, NotFoundError} from "./internal/errors.js";
import type {
	EncodedKey,
	KeyRangeSpec,
	ObjectStoreMeta,
	IndexMeta,
	DatabaseMeta,
	CursorDirection,
	StoredRecord,
	StoredValue,
} from "./internal/types.js";
import type {
	IDBBackend,
	IDBBackendConnection,
	IDBBackendTransaction,
	IDBBackendCursor,
	IDBValueCodec,
} from "./internal/backend.js";

/**
 * Extract a raw property value at a dot-path WITHOUT key validation.
 * Used for multiEntry indexes where individual elements are validated separately.
 */
function extractRawPropertyValue(value: unknown, path: string): unknown {
	if (path === "") return value;
	const parts = path.split(".");
	let current: unknown = value;
	for (const part of parts) {
		if (current == null) return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

// ============================================================================
// Sorted array helpers
// ============================================================================

interface SortedEntry {
	key: Uint8Array;
	value: StoredValue;
}

interface IndexEntry {
	key: Uint8Array; // index key
	primaryKey: Uint8Array;
}

function binarySearch(arr: SortedEntry[], key: Uint8Array): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (compareKeys(arr[mid].key, key) < 0) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function binarySearchIndex(arr: IndexEntry[], key: Uint8Array): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const cmp = compareKeys(arr[mid].key, key);
		if (cmp < 0) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function matchesRange(key: Uint8Array, range?: KeyRangeSpec): boolean {
	if (!range) return true;
	if (range.lower) {
		const cmp = compareKeys(key, range.lower);
		if (range.lowerOpen ? cmp <= 0 : cmp < 0) return false;
	}
	if (range.upper) {
		const cmp = compareKeys(key, range.upper);
		if (range.upperOpen ? cmp >= 0 : cmp > 0) return false;
	}
	return true;
}

// ============================================================================
// Memory Store
// ============================================================================

class MemoryStore {
	meta: ObjectStoreMeta;
	data!: SortedEntry[];
	autoIncrementCurrent!: number;

	constructor(meta: ObjectStoreMeta) {
		this.meta = meta;
		this.data = [];
		this.autoIncrementCurrent = 0;
	}

	clone(): MemoryStore {
		const store = new MemoryStore({...this.meta});
		store.data = this.data.map((e) => ({
			key: new Uint8Array(e.key),
			// Stored values are never mutated, so snapshots can share them
			value: e.value,
		}));
		store.autoIncrementCurrent = this.autoIncrementCurrent;
		return store;
	}
}

class MemoryIndex {
	meta: IndexMeta;
	data!: IndexEntry[];

	constructor(meta: IndexMeta) {
		this.meta = meta;
		this.data = [];
	}

	clone(): MemoryIndex {
		const idx = new MemoryIndex({...this.meta});
		idx.data = this.data.map((e) => ({
			key: new Uint8Array(e.key),
			primaryKey: new Uint8Array(e.primaryKey),
		}));
		return idx;
	}
}

// ============================================================================
// Memory Database
// ============================================================================

interface MemoryDatabase {
	name: string;
	version: number;
	/** Version visible to databases() — only updated on versionchange commit. */
	committedVersion: number;
	stores: Map<string, MemoryStore>;
	indexes: Map<string, MemoryIndex>; // key: "storeName/indexName"
}

// ============================================================================
// Memory Transaction
// ============================================================================

class MemoryTransaction implements IDBBackendTransaction {
	#db: MemoryDatabase;
	// Snapshots for rollback (readwrite/versionchange)
	#snapshot!: {
		stores: Map<string, MemoryStore>;
		indexes: Map<string, MemoryIndex>;
		version: number;
	} | null;

	constructor(
		db: MemoryDatabase,
		_storeNames: string[],
		mode: "readonly" | "readwrite" | "versionchange",
	) {
		this.#db = db;
		this.#snapshot = null;

		// Save snapshot for rollback
		if (mode !== "readonly") {
			this.#snapshot = {
				stores: new Map(
					Array.from(db.stores.entries()).map(([k, v]) => [k, v.clone()]),
				),
				indexes: new Map(
					Array.from(db.indexes.entries()).map(([k, v]) => [k, v.clone()]),
				),
				version: db.version,
			};
		}
	}

	// ---- Schema operations ----

	createObjectStore(meta: ObjectStoreMeta): void {
		this.#db.stores.set(meta.name, new MemoryStore(meta));
	}

	deleteObjectStore(name: string): void {
		this.#db.stores.delete(name);
		// Delete all indexes for this store
		for (const [key] of this.#db.indexes) {
			if (key.startsWith(name + "/")) {
				this.#db.indexes.delete(key);
			}
		}
	}

	renameObjectStore(oldName: string, newName: string): void {
		const store = this.#db.stores.get(oldName);
		if (!store) return;
		this.#db.stores.delete(oldName);
		store.meta = {...store.meta, name: newName};
		this.#db.stores.set(newName, store);
		// Rename index keys that reference this store
		for (const [key, idx] of this.#db.indexes) {
			if (key.startsWith(oldName + "/")) {
				const indexName = key.slice(oldName.length + 1);
				this.#db.indexes.delete(key);
				idx.meta = {...idx.meta, storeName: newName};
				this.#db.indexes.set(`${newName}/${indexName}`, idx);
			}
		}
	}

	createIndex(meta: IndexMeta): void {
		const indexKey = `${meta.storeName}/${meta.name}`;
		const idx = new MemoryIndex(meta);
		this.#db.indexes.set(indexKey, idx);

		// Populate index from existing data
		const store = this.#db.stores.get(meta.storeName);
		if (store) {
			for (const entry of store.data) {
				this.#addToIndex(idx, entry.key, entry.value, meta);
			}
		}
	}

	deleteIndex(storeName: string, indexName: string): void {
		this.#db.indexes.delete(`${storeName}/${indexName}`);
	}

	renameIndex(storeName: string, oldName: string, newName: string): void {
		const key = `${storeName}/${oldName}`;
		const idx = this.#db.indexes.get(key);
		if (!idx) return;
		this.#db.indexes.delete(key);
		idx.meta = {...idx.meta, name: newName};
		this.#db.indexes.set(`${storeName}/${newName}`, idx);
	}

	// ---- Data operations ----

	get(storeName: string, key: EncodedKey): StoredRecord | undefined {
		const store = this.#getStore(storeName);
		const idx = binarySearch(store.data, key);
		if (
			idx < store.data.length &&
			compareKeys(store.data[idx].key, key) === 0
		) {
			return store.data[idx];
		}
		return undefined;
	}

	getAll(
		storeName: string,
		range?: KeyRangeSpec,
		count?: number,
	): StoredRecord[] {
		const store = this.#getStore(storeName);
		const results: StoredRecord[] = [];
		for (const entry of store.data) {
			if (matchesRange(entry.key, range)) {
				results.push(entry);
				if (count !== undefined && results.length >= count) break;
			}
		}
		return results;
	}

	getAllKeys(
		storeName: string,
		range?: KeyRangeSpec,
		count?: number,
	): EncodedKey[] {
		const store = this.#getStore(storeName);
		const results: EncodedKey[] = [];
		for (const entry of store.data) {
			if (matchesRange(entry.key, range)) {
				results.push(entry.key);
				if (count !== undefined && results.length >= count) break;
			}
		}
		return results;
	}

	put(storeName: string, key: EncodedKey, value: StoredValue): void {
		const store = this.#getStore(storeName);
		const idx = binarySearch(store.data, key);

		// Remove old index entries if updating
		let oldEntry: {key: Uint8Array; value: StoredValue} | null = null;
		if (
			idx < store.data.length &&
			compareKeys(store.data[idx].key, key) === 0
		) {
			oldEntry = store.data[idx];
			this.#removeFromIndexes(storeName, oldEntry.key, oldEntry.value);
			store.data[idx] = {key, value};
		} else {
			store.data.splice(idx, 0, {key, value});
		}

		// Add new index entries — roll back on constraint error
		try {
			this.#addToAllIndexes(storeName, key, value);
		} catch (e) {
			if (oldEntry) {
				// Restore the old entry
				store.data[idx] = oldEntry;
				this.#addToAllIndexes(storeName, oldEntry.key, oldEntry.value);
			} else {
				// Remove the newly inserted entry
				store.data.splice(idx, 1);
			}
			throw e;
		}
	}

	add(storeName: string, key: EncodedKey, value: StoredValue): void {
		const store = this.#getStore(storeName);
		const idx = binarySearch(store.data, key);
		if (
			idx < store.data.length &&
			compareKeys(store.data[idx].key, key) === 0
		) {
			throw ConstraintError(
				`Key already exists in object store "${storeName}"`,
			);
		}
		store.data.splice(idx, 0, {key, value});
		// Add index entries — roll back on constraint error
		try {
			this.#addToAllIndexes(storeName, key, value);
		} catch (e) {
			store.data.splice(idx, 1);
			throw e;
		}
	}

	delete(storeName: string, range: KeyRangeSpec): void {
		const store = this.#getStore(storeName);
		const toRemove: number[] = [];
		for (let i = 0; i < store.data.length; i++) {
			if (matchesRange(store.data[i].key, range)) {
				this.#removeFromIndexes(
					storeName,
					store.data[i].key,
					store.data[i].value,
				);
				toRemove.push(i);
			}
		}
		// Remove in reverse order to preserve indices
		for (let i = toRemove.length - 1; i >= 0; i--) {
			store.data.splice(toRemove[i], 1);
		}
	}

	clear(storeName: string): void {
		const store = this.#getStore(storeName);
		store.data = [];
		// Clear all indexes for this store
		for (const [key, idx] of this.#db.indexes) {
			if (key.startsWith(storeName + "/")) {
				idx.data = [];
			}
		}
	}

	count(storeName: string, range?: KeyRangeSpec): number {
		const store = this.#getStore(storeName);
		if (!range) return store.data.length;
		let count = 0;
		for (const entry of store.data) {
			if (matchesRange(entry.key, range)) count++;
		}
		return count;
	}

	// ---- Index operations ----

	indexGet(
		storeName: string,
		indexName: string,
		key: EncodedKey,
	): StoredRecord | undefined {
		const idx = this.#getIndex(storeName, indexName);
		const pos = binarySearchIndex(idx.data, key);
		if (pos < idx.data.length && compareKeys(idx.data[pos].key, key) === 0) {
			return this.get(storeName, idx.data[pos].primaryKey);
		}
		return undefined;
	}

	indexGetAll(
		storeName: string,
		indexName: string,
		range?: KeyRangeSpec,
		count?: number,
	): StoredRecord[] {
		const idx = this.#getIndex(storeName, indexName);
		const results: StoredRecord[] = [];
		for (const entry of idx.data) {
			if (matchesRange(entry.key, range)) {
				const record = this.get(storeName, entry.primaryKey);
				if (record) {
					results.push(record);
					if (count !== undefined && results.length >= count) break;
				}
			}
		}
		return results;
	}

	indexGetAllKeys(
		storeName: string,
		indexName: string,
		range?: KeyRangeSpec,
		count?: number,
	): EncodedKey[] {
		const idx = this.#getIndex(storeName, indexName);
		const results: EncodedKey[] = [];
		for (const entry of idx.data) {
			if (matchesRange(entry.key, range)) {
				results.push(entry.primaryKey);
				if (count !== undefined && results.length >= count) break;
			}
		}
		return results;
	}

	indexCount(
		storeName: string,
		indexName: string,
		range?: KeyRangeSpec,
	): number {
		const idx = this.#getIndex(storeName, indexName);
		if (!range) return idx.data.length;
		let count = 0;
		for (const entry of idx.data) {
			if (matchesRange(entry.key, range)) count++;
		}
		return count;
	}

	// ---- Cursors ----

	openCursor(
		storeName: string,
		range?: KeyRangeSpec,
		direction: CursorDirection = "next",
	): IDBBackendCursor | null {
		const store = this.#getStore(storeName);
		// Find first entry matching range in the given direction
		const first = this.#findFirstEntry(store.data, range, direction);
		if (!first) return null;
		return new MemoryCursor(store, range, direction, first);
	}

	openKeyCursor(
		storeName: string,
		range?: KeyRangeSpec,
		direction: CursorDirection = "next",
	): IDBBackendCursor | null {
		return this.openCursor(storeName, range, direction);
	}

	openIndexCursor(
		storeName: string,
		indexName: string,
		range?: KeyRangeSpec,
		direction: CursorDirection = "next",
	): IDBBackendCursor | null {
		const idx = this.#getIndex(storeName, indexName);
		const store = this.#getStore(storeName);

		// Find the first matching entry in the given direction
		let firstEntry: IndexEntry | null = null;

		if (direction === "next" || direction === "nextunique") {
			for (let i = 0; i < idx.data.length; i++) {
				if (matchesRange(idx.data[i].key, range)) {
					// Verify the primary key still exists in the store
					const record = this.get(storeName, idx.data[i].primaryKey);
					if (record) {
						firstEntry = idx.data[i];
						break;
					}
				}
			}
		} else if (direction === "prev") {
			for (let i = idx.data.length - 1; i >= 0; i--) {
				if (matchesRange(idx.data[i].key, range)) {
					const record = this.get(storeName, idx.data[i].primaryKey);
					if (record) {
						firstEntry = idx.data[i];
						break;
					}
				}
			}
		} else {
			// prevunique: start with the last unique key, but use first entry for that key
			let lastKey: Uint8Array | null = null;
			for (let i = idx.data.length - 1; i >= 0; i--) {
				if (matchesRange(idx.data[i].key, range)) {
					if (lastKey === null || compareKeys(idx.data[i].key, lastKey) !== 0) {
						lastKey = idx.data[i].key;
						// For prevunique, we want the first entry with this key value
						let firstWithKey = i;
						for (let j = i - 1; j >= 0; j--) {
							if (compareKeys(idx.data[j].key, lastKey) === 0) {
								firstWithKey = j;
							} else {
								break;
							}
						}
						const record = this.get(
							storeName,
							idx.data[firstWithKey].primaryKey,
						);
						if (record) {
							firstEntry = idx.data[firstWithKey];
							break;
						}
					}
				}
			}
		}

		if (!firstEntry) return null;
		return new MemoryIndexCursor(idx, store, range, direction, firstEntry);
	}

	openIndexKeyCursor(
		storeName: string,
		indexName: string,
		range?: KeyRangeSpec,
		direction: CursorDirection = "next",
	): IDBBackendCursor | null {
		// Same as openIndexCursor
		return this.openIndexCursor(storeName, indexName, range, direction);
	}

	// ---- Auto-increment ----

	nextAutoIncrementKey(storeName: string): number {
		const store = this.#getStore(storeName);
		// Spec: if current >= 2^53 (maximum safe key generator value), throw ConstraintError
		if (store.autoIncrementCurrent >= 2 ** 53) {
			throw ConstraintError("Key generator has reached its maximum value");
		}
		store.autoIncrementCurrent++;
		return store.autoIncrementCurrent;
	}

	maybeUpdateKeyGenerator(storeName: string, key: number): void {
		const store = this.#getStore(storeName);
		// Spec: set current number to smallest integer >= key.
		// If that integer >= 2^53, the generator is "used up".
		// Clamp at 2^53 so nextAutoIncrementKey will throw ConstraintError.
		const newValue = Math.min(Math.floor(key), 2 ** 53);
		if (newValue > store.autoIncrementCurrent) {
			store.autoIncrementCurrent = newValue;
		}
	}

	getAutoIncrementCurrent(storeName: string): number {
		return this.#getStore(storeName).autoIncrementCurrent;
	}

	setAutoIncrementCurrent(storeName: string, value: number): void {
		this.#getStore(storeName).autoIncrementCurrent = value;
	}

	// ---- Lifecycle ----

	commit(): void {
		// For memory backend, data is already in place.
		// Commit the version so databases() reflects it.
		this.#db.committedVersion = this.#db.version;
		this.#snapshot = null;
	}

	abort(): void {
		if (this.#snapshot) {
			this.#db.stores = this.#snapshot.stores;
			this.#db.indexes = this.#snapshot.indexes;
			this.#db.version = this.#snapshot.version;
			this.#snapshot = null;
		}
	}

	// ---- Private helpers ----

	#getStore(name: string): MemoryStore {
		const store = this.#db.stores.get(name);
		if (!store) {
			throw NotFoundError(`Object store "${name}" not found`);
		}
		return store;
	}

	#getIndex(storeName: string, indexName: string): MemoryIndex {
		const idx = this.#db.indexes.get(`${storeName}/${indexName}`);
		if (!idx) {
			throw NotFoundError(
				`Index "${indexName}" not found on store "${storeName}"`,
			);
		}
		return idx;
	}

	#findFirstEntry(
		data: SortedEntry[],
		range: KeyRangeSpec | undefined,
		direction: CursorDirection,
	): SortedEntry | null {
		if (direction === "next" || direction === "nextunique") {
			for (let i = 0; i < data.length; i++) {
				if (matchesRange(data[i].key, range)) return data[i];
			}
		} else {
			for (let i = data.length - 1; i >= 0; i--) {
				if (matchesRange(data[i].key, range)) return data[i];
			}
		}
		return null;
	}

	#addToAllIndexes(
		storeName: string,
		primaryKey: Uint8Array,
		value: StoredValue,
	): void {
		// Atomic across indexes: if a later unique index throws ConstraintError
		// after earlier indexes were mutated, roll those back so no phantom
		// entries survive (they otherwise persist when the request error is
		// preventDefault()'d and the transaction commits). Record each index
		// BEFORE mutating it, so a partial multiEntry insert in the failing
		// index is rolled back too.
		const touched: MemoryIndex[] = [];
		try {
			for (const [key, idx] of this.#db.indexes) {
				if (key.startsWith(storeName + "/")) {
					touched.push(idx);
					this.#addToIndex(idx, primaryKey, value, idx.meta);
				}
			}
		} catch (e) {
			for (const idx of touched) {
				idx.data = idx.data.filter(
					(entry) => compareKeys(entry.primaryKey, primaryKey) !== 0,
				);
			}
			throw e;
		}
	}

	#addToIndex(
		idx: MemoryIndex,
		primaryKey: Uint8Array,
		value: StoredValue,
		meta: IndexMeta,
	): void {
		// Key extraction only reads the stored value
		const decodedValue = value;

		let indexKeys: Uint8Array[];
		try {
			if (meta.multiEntry && typeof meta.keyPath === "string") {
				// For multiEntry, extract the raw value at the key path
				const rawValue = extractRawPropertyValue(decodedValue, meta.keyPath);
				if (rawValue === undefined) return; // No value at path
				if (Array.isArray(rawValue)) {
					// Spec: for each element, validate individually; skip invalid ones
					indexKeys = [];
					const seen = new Set<string>();
					for (const item of rawValue) {
						try {
							const validated = validateKey(item);
							const encoded = encodeKey(validated);
							// Deduplicate per spec
							const encodedStr = encoded.join(",");
							if (!seen.has(encodedStr)) {
								seen.add(encodedStr);
								indexKeys.push(encoded);
							}
						} catch (_error) {
							// Skip invalid keys per spec
						}
					}
					if (indexKeys.length === 0) return;
				} else {
					// Not an array — validate as single key
					try {
						const validated = validateKey(rawValue);
						indexKeys = [encodeKey(validated)];
					} catch (_error) {
						return;
					}
				}
			} else {
				const extracted = extractKeyFromValue(decodedValue, meta.keyPath);
				indexKeys = [encodeKey(extracted)];
			}
		} catch (_error) {
			return; // Key extraction failed — skip this record for this index
		}

		for (const indexKey of indexKeys) {
			if (meta.unique) {
				// Check uniqueness
				const existing = binarySearchIndex(idx.data, indexKey);
				if (
					existing < idx.data.length &&
					compareKeys(idx.data[existing].key, indexKey) === 0
				) {
					throw ConstraintError(
						`Unique constraint violated for index "${meta.name}"`,
					);
				}
			}

			// Insert in sorted order (by index key, then primary key)
			const pos = binarySearchIndex(idx.data, indexKey);
			// Find the exact insertion point accounting for primary key ordering
			let insertPos = pos;
			while (
				insertPos < idx.data.length &&
				compareKeys(idx.data[insertPos].key, indexKey) === 0 &&
				compareKeys(idx.data[insertPos].primaryKey, primaryKey) < 0
			) {
				insertPos++;
			}
			idx.data.splice(insertPos, 0, {key: indexKey, primaryKey});
		}
	}

	#removeFromIndexes(
		storeName: string,
		primaryKey: Uint8Array,
		_value: StoredValue,
	): void {
		for (const [key, idx] of this.#db.indexes) {
			if (key.startsWith(storeName + "/")) {
				idx.data = idx.data.filter(
					(e) => compareKeys(e.primaryKey, primaryKey) !== 0,
				);
			}
		}
	}
}

// ============================================================================
// Cursor implementations
// ============================================================================

class MemoryCursor implements IDBBackendCursor {
	#store: MemoryStore;
	#range: KeyRangeSpec | undefined;
	#direction: CursorDirection;
	#currentKey: Uint8Array;
	#currentValue: StoredValue;

	constructor(
		store: MemoryStore,
		range: KeyRangeSpec | undefined,
		direction: CursorDirection,
		initialEntry: SortedEntry,
	) {
		this.#store = store;
		this.#range = range;
		this.#direction = direction;
		this.#currentKey = initialEntry.key;
		this.#currentValue = initialEntry.value;
	}

	get primaryKey(): EncodedKey {
		return this.#currentKey;
	}

	get key(): EncodedKey {
		return this.#currentKey;
	}

	get value(): StoredValue {
		return this.#currentValue;
	}

	continue(): boolean {
		// Find next entry in the live data that comes after the current key
		const data = this.#store.data;
		if (this.#direction === "next" || this.#direction === "nextunique") {
			// Find first entry with key > currentKey that matches range
			for (let i = 0; i < data.length; i++) {
				if (
					compareKeys(data[i].key, this.#currentKey) > 0 &&
					matchesRange(data[i].key, this.#range)
				) {
					this.#currentKey = data[i].key;
					this.#currentValue = data[i].value;
					return true;
				}
			}
		} else {
			// prev/prevunique: find last entry with key < currentKey that matches range
			for (let i = data.length - 1; i >= 0; i--) {
				if (
					compareKeys(data[i].key, this.#currentKey) < 0 &&
					matchesRange(data[i].key, this.#range)
				) {
					this.#currentKey = data[i].key;
					this.#currentValue = data[i].value;
					return true;
				}
			}
		}
		return false;
	}
}

class MemoryIndexCursor implements IDBBackendCursor {
	#index: MemoryIndex;
	#store: MemoryStore;
	#range: KeyRangeSpec | undefined;
	#direction: CursorDirection;
	#currentKey: Uint8Array;
	#currentPrimaryKey: Uint8Array;
	#currentValue: StoredValue;

	constructor(
		index: MemoryIndex,
		store: MemoryStore,
		range: KeyRangeSpec | undefined,
		direction: CursorDirection,
		initialEntry: IndexEntry,
	) {
		this.#index = index;
		this.#store = store;
		this.#range = range;
		this.#direction = direction;
		this.#currentKey = initialEntry.key;
		this.#currentPrimaryKey = initialEntry.primaryKey;
		// Cache value at positioning time
		this.#currentValue = this.#lookupValue(initialEntry.primaryKey);
	}

	get primaryKey(): EncodedKey {
		return this.#currentPrimaryKey;
	}

	get key(): EncodedKey {
		return this.#currentKey;
	}

	get value(): StoredValue {
		return this.#currentValue;
	}

	#lookupValue(pk: Uint8Array): StoredValue {
		const data = this.#store.data;
		for (let i = 0; i < data.length; i++) {
			if (compareKeys(data[i].key, pk) === 0) {
				return data[i].value;
			}
		}
		// An index entry always has its record; nothing to return otherwise
		return undefined;
	}

	continue(): boolean {
		const data = this.#index.data;
		if (this.#direction === "next") {
			// Find next entry after current (key, primaryKey)
			for (let i = 0; i < data.length; i++) {
				const keyCmp = compareKeys(data[i].key, this.#currentKey);
				if (
					keyCmp > 0 ||
					(keyCmp === 0 &&
						compareKeys(data[i].primaryKey, this.#currentPrimaryKey) > 0)
				) {
					if (matchesRange(data[i].key, this.#range)) {
						this.#currentKey = data[i].key;
						this.#currentPrimaryKey = data[i].primaryKey;
						this.#currentValue = this.#lookupValue(data[i].primaryKey);
						return true;
					}
				}
			}
		} else if (this.#direction === "nextunique") {
			// Find next entry with a different (greater) key
			for (let i = 0; i < data.length; i++) {
				if (
					compareKeys(data[i].key, this.#currentKey) > 0 &&
					matchesRange(data[i].key, this.#range)
				) {
					this.#currentKey = data[i].key;
					this.#currentPrimaryKey = data[i].primaryKey;
					this.#currentValue = this.#lookupValue(data[i].primaryKey);
					return true;
				}
			}
		} else if (this.#direction === "prev") {
			// Find previous entry before current (key, primaryKey)
			for (let i = data.length - 1; i >= 0; i--) {
				const keyCmp = compareKeys(data[i].key, this.#currentKey);
				if (
					keyCmp < 0 ||
					(keyCmp === 0 &&
						compareKeys(data[i].primaryKey, this.#currentPrimaryKey) < 0)
				) {
					if (matchesRange(data[i].key, this.#range)) {
						this.#currentKey = data[i].key;
						this.#currentPrimaryKey = data[i].primaryKey;
						this.#currentValue = this.#lookupValue(data[i].primaryKey);
						return true;
					}
				}
			}
		} else {
			// prevunique: find previous entry with a different (lesser) key
			for (let i = data.length - 1; i >= 0; i--) {
				if (
					compareKeys(data[i].key, this.#currentKey) < 0 &&
					matchesRange(data[i].key, this.#range)
				) {
					// For prevunique, we want the FIRST entry with this key (lowest primaryKey)
					const targetKey = data[i].key;
					let firstWithKey = i;
					for (let j = i - 1; j >= 0; j--) {
						if (compareKeys(data[j].key, targetKey) === 0) {
							firstWithKey = j;
						} else {
							break;
						}
					}
					this.#currentKey = data[firstWithKey].key;
					this.#currentPrimaryKey = data[firstWithKey].primaryKey;
					this.#currentValue = this.#lookupValue(data[firstWithKey].primaryKey);
					return true;
				}
			}
		}
		return false;
	}
}

// ============================================================================
// Memory Connection
// ============================================================================

class MemoryConnection implements IDBBackendConnection {
	#db: MemoryDatabase;

	constructor(db: MemoryDatabase) {
		this.#db = db;
	}

	getMetadata(): DatabaseMeta {
		const objectStores = new Map<string, ObjectStoreMeta>();
		for (const [name, store] of this.#db.stores) {
			objectStores.set(name, {...store.meta});
		}

		const indexes = new Map<string, IndexMeta[]>();
		for (const [key, idx] of this.#db.indexes) {
			const storeName = key.split("/")[0];
			if (!indexes.has(storeName)) {
				indexes.set(storeName, []);
			}
			indexes.get(storeName)!.push({...idx.meta});
		}

		return {
			name: this.#db.name,
			version: this.#db.version,
			objectStores,
			indexes,
		};
	}

	beginTransaction(
		storeNames: string[],
		mode: "readonly" | "readwrite" | "versionchange",
	): IDBBackendTransaction {
		return new MemoryTransaction(this.#db, storeNames, mode);
	}

	setVersion(version: number): void {
		this.#db.version = version;
	}

	commitVersion(): void {
		this.#db.committedVersion = this.#db.version;
	}

	close(): void {
		// No resources to release — GC handles in-memory data.
	}
}

// ============================================================================
// Memory Backend
// ============================================================================

/**
 * The API layer hands over a clone nothing else refers to, so it is stored
 * as it is. Reads get a clone of their own, because callers may mutate it.
 */
const memoryCodec: IDBValueCodec = {
	encode: (value) => value,
	decode: (stored) => structuredClone(stored),
};

export class MemoryBackend implements IDBBackend {
	#databases!: Map<string, MemoryDatabase>;
	readonly codec: IDBValueCodec;

	constructor() {
		this.codec = memoryCodec;
		this.#databases = new Map<string, MemoryDatabase>();
	}

	async open(name: string, _version: number): Promise<IDBBackendConnection> {
		let db = this.#databases.get(name);
		if (!db) {
			db = {
				name,
				version: 0,
				committedVersion: 0,
				stores: new Map(),
				indexes: new Map(),
			};
			this.#databases.set(name, db);
		}
		// Don't set version here — the factory sets it via connection.setVersion()
		// AFTER creating the versionchange transaction (so the snapshot captures
		// the old version for correct rollback on abort).
		return new MemoryConnection(db);
	}

	deleteDatabase(name: string): void {
		this.#databases.delete(name);
	}

	databases(): Array<{name: string; version: number}> {
		// Return only databases whose version has been committed.
		// Databases mid-versionchange (committedVersion still 0 for new DBs,
		// or stale for upgrades) are excluded or show the old version.
		const result: Array<{name: string; version: number}> = [];
		for (const [name, db] of this.#databases) {
			if (db.committedVersion > 0) {
				result.push({name, version: db.committedVersion});
			}
		}
		return result;
	}

	getVersion(name: string): number {
		return this.#databases.get(name)?.committedVersion ?? 0;
	}

	close(_name: string): void {
		// No-op for memory backend
	}
}
