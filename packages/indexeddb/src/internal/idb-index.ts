/**
 * IDBIndex implementation.
 */

import {assertBrand} from "./brand.js";
import {IDBCursor, IDBCursorWithValue} from "./cursor.js";
import {InvalidStateError, TransactionInactiveError} from "./errors.js";
import {IDBKeyRange} from "./key-range.js";
import {decodeKey, encodeKey, validateKey} from "./key.js";
import {IDBRecord, normalizeGetAllCount} from "./object-store.js";
import {IDBRequest} from "./request.js";
import {
	kActive,
	kBackendTx,
	kCodec,
	kDeleted,
	kExecuteRequest,
	kIndexNames,
	kRecordIndexRename,
	kRevertName,
	kSetSource,
	kToSpec,
} from "./symbols.js";
import type {IDBTransaction} from "./transaction.js";
import type {IndexMeta, KeyRangeSpec} from "./types.js";

function enforceRangeCount(count: unknown): void {
	const n = Number(count);
	if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) {
		throw new TypeError(
			"The count parameter is not a valid unsigned long value.",
		);
	}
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

const kUnique = Symbol("unique");
const kMultiEntry = Symbol("multiEntry");
const kObjectStore = Symbol("objectStore");
const kName = Symbol("name");
const kTransaction = Symbol("transaction");
const kStoreName = Symbol("storeName");
const kKeyPath = Symbol("keyPath");
const kKeyPathCache = Symbol("keyPathCache");

export interface IDBIndex {
	[kUnique]: boolean;
	[kMultiEntry]: boolean;
	[kObjectStore]: any;
	[kName]: string;
	[kTransaction]: IDBTransaction;
	[kStoreName]: string;
	[kKeyPath]: string | string[];
	[kKeyPathCache]: string[] | null;
}

export class IDBIndex {
	[kDeleted]!: boolean;

	constructor(
		transaction: IDBTransaction,
		storeName: string,
		meta: IndexMeta,
		objectStore: any,
	) {
		this[kTransaction] = transaction;
		this[kStoreName] = storeName;
		this[kName] = meta.name;
		this[kKeyPath] = meta.keyPath;
		this[kUnique] = meta.unique;
		this[kMultiEntry] = meta.multiEntry;
		this[kObjectStore] = objectStore;
		this[kDeleted] = false;
		this[kKeyPathCache] = null;
	}

	get [Symbol.toStringTag](): string {
		return "IDBIndex";
	}

	get name(): string {
		assertBrand(this, kObjectStore);
		return this[kName];
	}

	set name(newName: string) {
		assertBrand(this, kObjectStore);
		// Web IDL: DOMString setter stringifies the value
		newName = String(newName);
		// Spec: renaming is only allowed during versionchange transactions
		if (this[kTransaction].mode !== "versionchange") {
			throw InvalidStateError(
				"Index name can only be changed during a versionchange transaction",
			);
		}
		if (!this[kTransaction][kActive]) {
			throw TransactionInactiveError("Transaction is not active");
		}
		if (this[kDeleted] || this.objectStore[kDeleted]) {
			throw InvalidStateError("Index or its object store has been deleted");
		}
		const oldName = this[kName];
		if (newName === oldName) return;
		// Spec: ConstraintError if an index with the new name already exists on the same store
		if (this.objectStore[kIndexNames].includes(newName)) {
			throw new DOMException(
				`Index "${newName}" already exists on store "${this[kStoreName]}"`,
				"ConstraintError",
			);
		}
		// Rename in backend
		this[kTransaction][kBackendTx].renameIndex(
			this[kStoreName],
			oldName,
			newName,
		);
		this[kName] = newName;
		// Update objectStore[kIndexNames]
		const idx = this.objectStore[kIndexNames].indexOf(oldName);
		if (idx >= 0) {
			this.objectStore[kIndexNames][idx] = newName;
		}
		// Record for abort reversion
		this[kTransaction][kRecordIndexRename](
			this,
			this.objectStore,
			oldName,
			newName,
		);
	}

	get keyPath(): string | string[] {
		assertBrand(this, kObjectStore);
		// Spec: return same array instance on repeated access
		if (Array.isArray(this[kKeyPath])) {
			if (!this[kKeyPathCache]) {
				this[kKeyPathCache] = [...this[kKeyPath]];
			}
			return this[kKeyPathCache];
		}
		return this[kKeyPath];
	}

	get unique(): boolean {
		assertBrand(this, kObjectStore);
		return this[kUnique];
	}

	get multiEntry(): boolean {
		assertBrand(this, kObjectStore);
		return this[kMultiEntry];
	}

	get objectStore(): any {
		assertBrand(this, kObjectStore);
		return this[kObjectStore];
	}

	get(query: IDBValidKey | IDBKeyRange): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		if (!(query instanceof IDBKeyRange)) {
			validateKey(query);
		}
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (query instanceof IDBKeyRange) {
				const results = tx.indexGetAll(
					this[kStoreName],
					this.name,
					query[kToSpec](),
					1,
				);
				return results.length > 0
					? this[kTransaction][kCodec].decode(results[0].value)
					: undefined;
			}
			const encoded = encodeKey(validateKey(query));
			const record = tx.indexGet(this[kStoreName], this.name, encoded);
			return record
				? this[kTransaction][kCodec].decode(record.value)
				: undefined;
		});
	}

	getKey(query: IDBValidKey | IDBKeyRange): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		if (!(query instanceof IDBKeyRange)) {
			validateKey(query);
		}
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			if (query instanceof IDBKeyRange) {
				const keys = tx.indexGetAllKeys(
					this[kStoreName],
					this.name,
					query[kToSpec](),
					1,
				);
				return keys.length > 0 ? decodeKey(keys[0]) : undefined;
			}
			const encoded = encodeKey(validateKey(query));
			const record = tx.indexGet(this[kStoreName], this.name, encoded);
			return record ? decodeKey(record.key) : undefined;
		});
	}

	getAll(queryOrOptions?: any, count?: number): IDBRequest {
		assertBrand(this, kObjectStore);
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
			if (direction && direction !== "next") {
				// Use cursor for non-default directions
				const results: any[] = [];
				const cursor = tx.openIndexCursor(
					this[kStoreName],
					this.name,
					range,
					direction as any,
				);
				if (cursor) {
					do {
						results.push(this[kTransaction][kCodec].decode(cursor.value));
						if (cnt !== undefined && results.length >= cnt) break;
					} while (cursor.continue());
				}
				return results;
			}
			const records = tx.indexGetAll(this[kStoreName], this.name, range, cnt);
			return records.map((r) => this[kTransaction][kCodec].decode(r.value));
		});
	}

	getAllKeys(queryOrOptions?: any, count?: number): IDBRequest {
		assertBrand(this, kObjectStore);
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
			if (direction && direction !== "next") {
				// Use cursor for non-default directions
				const results: any[] = [];
				const cursor = tx.openIndexKeyCursor(
					this[kStoreName],
					this.name,
					range,
					direction as any,
				);
				if (cursor) {
					do {
						results.push(decodeKey(cursor.primaryKey));
						if (cnt !== undefined && results.length >= cnt) break;
					} while (cursor.continue());
				}
				return results;
			}
			return tx
				.indexGetAllKeys(this[kStoreName], this.name, range, cnt)
				.map((k) => decodeKey(k));
		});
	}

	getAllRecords(options?: any): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		const {query, count, direction} = parseGetAllArgs(options);
		if (count !== undefined) enforceRangeCount(count);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			// Use cursor-based iteration to get index key, primary key, and value
			const results: IDBRecord[] = [];
			const cursor = tx.openIndexCursor(
				this[kStoreName],
				this.name,
				range,
				(direction || "next") as any,
			);
			if (cursor) {
				do {
					const record = tx.get(this[kStoreName], cursor.primaryKey);
					results.push(
						new IDBRecord(
							decodeKey(cursor.key),
							decodeKey(cursor.primaryKey),
							record
								? this[kTransaction][kCodec].decode(record.value)
								: undefined,
						),
					);
					if (count !== undefined && results.length >= count) break;
				} while (cursor.continue());
			}
			return results;
		});
	}

	count(query?: IDBValidKey | IDBKeyRange | null): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			return tx.indexCount(this[kStoreName], this.name, range);
		});
	}

	openCursor(
		query?: IDBValidKey | IDBKeyRange | null,
		direction?: IDBCursorDirection,
	): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			const cursor = tx.openIndexCursor(
				this[kStoreName],
				this.name,
				range,
				direction as any,
			);
			if (!cursor) return null;

			return wrapCursor(this, cursor, request, direction);
		});
	}

	openKeyCursor(
		query?: IDBValidKey | IDBKeyRange | null,
		direction?: IDBCursorDirection,
	): IDBRequest {
		assertBrand(this, kObjectStore);
		checkActive(this);
		const range = toRangeSpec(query);
		const request = new IDBRequest();
		request[kSetSource](this);

		return this[kTransaction][kExecuteRequest](request, (tx) => {
			const cursor = tx.openIndexKeyCursor(
				this[kStoreName],
				this.name,
				range,
				direction as any,
			);
			if (!cursor) return null;

			return wrapKeyCursor(this, cursor, request, direction);
		});
	}

	/** @internal - Revert name after transaction abort */
	[kRevertName](name: string): void {
		this[kName] = name;
	}
}

function checkActive(index: IDBIndex): void {
	if (index[kDeleted] || index.objectStore[kDeleted]) {
		throw InvalidStateError("Index or its object store has been deleted");
	}
	if (!index[kTransaction][kActive]) {
		throw TransactionInactiveError("Transaction is not active");
	}
}

function toRangeSpec(
	query: IDBValidKey | IDBKeyRange | null | undefined,
): KeyRangeSpec | undefined {
	if (query == null) return undefined;
	if (query instanceof IDBKeyRange) return query[kToSpec]();
	const key = encodeKey(validateKey(query));
	return {lower: key, upper: key, lowerOpen: false, upperOpen: false};
}

function wrapCursor(
	index: IDBIndex,
	backendCursor: any,
	request: IDBRequest,
	cursorDirection: IDBCursorDirection = "next",
): IDBCursorWithValue {
	return new IDBCursorWithValue(
		backendCursor,
		request,
		index[kTransaction],
		index,
		cursorDirection,
	);
}

function wrapKeyCursor(
	index: IDBIndex,
	backendCursor: any,
	request: IDBRequest,
	cursorDirection: IDBCursorDirection = "next",
): IDBCursor {
	return new IDBCursor(
		backendCursor,
		request,
		index[kTransaction],
		index,
		cursorDirection,
	);
}
