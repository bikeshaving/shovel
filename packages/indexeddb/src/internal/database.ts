/**
 * IDBDatabase implementation.
 */

import type {IDBBackendConnection, IDBValueCodec} from "./backend.js";
import {assertBrand} from "./brand.js";
import {InvalidStateError, NotFoundError} from "./errors.js";
import {SafeEventTarget} from "./event-target.js";
import type {IDBObjectStore} from "./object-store.js";
import type {TransactionScheduler} from "./scheduler.js";
import {
	kClosed,
	kCodec,
	kConnection,
	kFinishClose,
	kFinished,
	kGetStoreMeta,
	kOnDone,
	kParent,
	kRefreshStoreNames,
	kScheduleAutoCommit,
	kScheduleDeactivation,
	kSetOnClose,
	kSetVersion,
	kStart,
	kUpgradeTx,
} from "./symbols.js";
import {IDBTransaction} from "./transaction.js";
import {makeDOMStringList} from "./types.js";
import type {ObjectStoreMeta, TransactionMode} from "./types.js";

const kName = Symbol("name");
const kVersion = Symbol("version");
const kScheduler = Symbol("scheduler");
const kObjectStoreNames = Symbol("objectStoreNames");
const kOnabortHandler = Symbol("onabortHandler");
const kOncloseHandler = Symbol("oncloseHandler");
const kOnerrorHandler = Symbol("onerrorHandler");
const kOnversionchangeHandler = Symbol("onversionchangeHandler");
const kOnCloseCallback = Symbol("onCloseCallback");

export interface IDBDatabase {
	[kName]: string;
	[kVersion]: number;
	[kConnection]: IDBBackendConnection;
	[kScheduler]: TransactionScheduler | null;
	[kClosed]: boolean;
	[kObjectStoreNames]: string[];
	[kOnabortHandler]: ((ev: Event) => void) | null;
	[kOncloseHandler]: ((ev: Event) => void) | null;
	[kOnerrorHandler]: ((ev: Event) => void) | null;
	[kOnversionchangeHandler]: ((ev: Event) => void) | null;
	[kOnCloseCallback]: (() => void) | null;
}

export class IDBDatabase extends SafeEventTarget {
	/** @internal - the running versionchange transaction, if any */
	[kUpgradeTx]: IDBTransaction | null;

	/** @internal - how the backend stores values */
	[kCodec]: IDBValueCodec;

	constructor(
		name: string,
		version: number,
		connection: IDBBackendConnection,
		codec: IDBValueCodec,
		scheduler: TransactionScheduler | null = null,
	) {
		super();
		this[kName] = name;
		this[kVersion] = version;
		this[kConnection] = connection;
		this[kCodec] = codec;
		this[kScheduler] = scheduler;
		this[kClosed] = false;
		this[kUpgradeTx] = null;
		this[kOnabortHandler] = null;
		this[kOncloseHandler] = null;
		this[kOnerrorHandler] = null;
		this[kOnversionchangeHandler] = null;
		this[kOnCloseCallback] = null;

		const meta = connection.getMetadata();
		this[kObjectStoreNames] = Array.from(meta.objectStores.keys());
	}

	get [Symbol.toStringTag](): string {
		return "IDBDatabase";
	}

	get onabort(): ((ev: Event) => void) | null {
		assertBrand(this, kName);
		return this[kOnabortHandler];
	}

	set onabort(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kName);
		if (this[kOnabortHandler]) {
			this.removeEventListener("abort", this[kOnabortHandler]);
		}
		this[kOnabortHandler] = handler;
		if (handler) {
			this.addEventListener("abort", handler);
		}
	}

	get onclose(): ((ev: Event) => void) | null {
		assertBrand(this, kName);
		return this[kOncloseHandler];
	}

	set onclose(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kName);
		if (this[kOncloseHandler]) {
			this.removeEventListener("close", this[kOncloseHandler]);
		}
		this[kOncloseHandler] = handler;
		if (handler) {
			this.addEventListener("close", handler);
		}
	}

	get onerror(): ((ev: Event) => void) | null {
		assertBrand(this, kName);
		return this[kOnerrorHandler];
	}

	set onerror(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kName);
		if (this[kOnerrorHandler]) {
			this.removeEventListener("error", this[kOnerrorHandler]);
		}
		this[kOnerrorHandler] = handler;
		if (handler) {
			this.addEventListener("error", handler);
		}
	}

	get onversionchange(): ((ev: Event) => void) | null {
		assertBrand(this, kName);
		return this[kOnversionchangeHandler];
	}

	set onversionchange(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kName);
		if (this[kOnversionchangeHandler]) {
			this.removeEventListener("versionchange", this[kOnversionchangeHandler]);
		}
		this[kOnversionchangeHandler] = handler;
		if (handler) {
			this.addEventListener("versionchange", handler);
		}
	}

	get name(): string {
		assertBrand(this, kName);
		return this[kName];
	}

	get version(): number {
		assertBrand(this, kName);
		return this[kVersion];
	}

	get objectStoreNames(): DOMStringList {
		assertBrand(this, kName);
		return makeDOMStringList(this[kObjectStoreNames]);
	}

	/**
	 * Create a transaction.
	 */
	transaction(
		storeNames: string | string[],
		mode: IDBTransactionMode = "readonly",
		options?: {durability?: string},
	): IDBTransaction {
		assertBrand(this, kName);
		if (this[kClosed]) {
			throw InvalidStateError("Database connection is closed");
		}

		if (this[kUpgradeTx] && !this[kUpgradeTx][kFinished]) {
			throw InvalidStateError("A version change transaction is running");
		}

		const rawNames = typeof storeNames === "string"
			? [storeNames]
			: [...storeNames];
		// Spec: deduplicate and sort store names
		const names = [...new Set(rawNames)].sort();

		if (names.length === 0) {
			throw new DOMException(
				"The storeNames parameter must not be empty",
				"InvalidAccessError",
			);
		}

		// Validate store names
		for (const name of names) {
			if (!this[kObjectStoreNames].includes(name)) {
				throw NotFoundError(`Object store "${name}" not found`);
			}
		}

		// Spec: mode check comes after store name validation
		if (mode !== "readonly" && mode !== "readwrite") {
			throw new TypeError(
				`Failed to execute 'transaction' on 'IDBDatabase': The provided value '${mode}' is not a valid enum value of type IDBTransactionMode.`,
			);
		}

		const durability = options?.durability ?? "default";
		if (
			durability !== "default" &&
			durability !== "strict" &&
			durability !== "relaxed"
		) {
			throw new TypeError(
				`Failed to execute 'transaction' on 'IDBDatabase': The provided value '${durability}' is not a valid enum value of type IDBTransactionDurability.`,
			);
		}

		// Create transaction with deferred backend tx (scheduler controls start)
		const tx = new IDBTransaction(
			this,
			names,
			mode as TransactionMode,
			null,
			durability,
		);
		// Set parent for event bubbling: transaction → database
		tx[kParent] = this;

		if (this[kScheduler]) {
			const conn = this[kConnection];
			const entry = this[kScheduler].enqueue(names, mode as string, () => {
				const backendTx = conn.beginTransaction(names, mode as TransactionMode);
				tx[kStart](backendTx);
			});
			tx[kOnDone] = () => this[kScheduler]!.done(entry);
		} else {
			// No scheduler — start immediately (legacy/test path)
			const backendTx = this[kConnection].beginTransaction(
				names,
				mode as TransactionMode,
			);
			tx[kStart](backendTx);
		}

		// Schedule auto-commit so empty transactions (no requests) complete
		tx[kScheduleAutoCommit]();
		// Spec: deactivate after the creating task's microtask checkpoint
		tx[kScheduleDeactivation]();
		return tx;
	}

	/**
	 * Create an object store (versionchange transactions only).
	 */
	createObjectStore(
		_name: string,
		_options?: IDBObjectStoreParameters,
	): IDBObjectStore {
		if (!(this instanceof IDBDatabase)) {
			throw new TypeError("Illegal invocation");
		}
		// This base implementation is only called outside of versionchange.
		// During upgradeneeded, factory.ts replaces this method.
		throw InvalidStateError(
			"Failed to execute 'createObjectStore' on 'IDBDatabase': " +
				"The database is not running a version change transaction.",
		);
	}

	/**
	 * Delete an object store (versionchange transactions only).
	 */
	deleteObjectStore(_name: string): void {
		if (!(this instanceof IDBDatabase)) {
			throw new TypeError("Illegal invocation");
		}
		throw InvalidStateError(
			"Failed to execute 'deleteObjectStore' on 'IDBDatabase': " +
				"The database is not running a version change transaction.",
		);
	}

	/**
	 * Close the database connection.
	 * Per spec, sets the "close pending" flag immediately. The actual
	 * backend close is deferred if a versionchange transaction is
	 * still running (the factory completes the close when the tx finishes).
	 */
	close(): void {
		assertBrand(this, kName);
		if (this[kClosed]) return;
		this[kClosed] = true;
		// Defer backend close while a versionchange transaction is active
		if (this[kUpgradeTx] && !this[kUpgradeTx][kFinished]) {
			return;
		}
		this[kConnection].close();
		this[kOnCloseCallback]?.();
	}

	/** @internal - Actually close the backend connection (called by factory after upgrade tx finishes) */
	[kFinishClose](): void {
		this[kConnection].close();
		this[kOnCloseCallback]?.();
	}

	/** @internal - Get object store metadata */
	[kGetStoreMeta](name: string): ObjectStoreMeta {
		const meta = this[kConnection].getMetadata();
		const storeMeta = meta.objectStores.get(name);
		if (!storeMeta) {
			throw NotFoundError(`Object store "${name}" not found`);
		}
		return storeMeta;
	}

	/** @internal - Update store names after versionchange */
	[kRefreshStoreNames](): void {
		const meta = this[kConnection].getMetadata();
		this[kObjectStoreNames] = Array.from(meta.objectStores.keys());
	}

	/** @internal - Update version */
	[kSetVersion](version: number): void {
		this[kVersion] = version;
	}

	/** @internal - Set callback for when the connection is closed */
	[kSetOnClose](callback: () => void): void {
		this[kOnCloseCallback] = callback;
	}
}
