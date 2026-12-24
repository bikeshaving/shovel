/**
 * IDBTransaction implementation.
 *
 * Manages auto-commit: when no pending requests remain after all microtasks
 * settle, the transaction commits automatically. Events fire as macrotasks
 * (via setTimeout) per the IDB spec.
 */

import type {IDBBackendTransaction, IDBValueCodec} from "./backend.js";
import {assertBrand} from "./brand.js";
import {
	AbortError,
	InvalidStateError,
	TransactionInactiveError,
} from "./errors.js";
import {SafeEventTarget} from "./event-target.js";
import {IDBObjectStore} from "./object-store.js";
import type {IDBRequest} from "./request.js";
import {
	kAborted,
	kAbortWithError,
	kActive,
	kBackendTx,
	kCodec,
	kConnection,
	kDeactivate,
	kExecuteRequest,
	kFinished,
	kGetStoreMeta,
	kHoldOpen,
	kIndexNames,
	kLastDispatchHadError,
	kOnDone,
	kOnSyncAbort,
	kParent,
	kRecordIndexRename,
	kRefreshStoreNames,
	kReject,
	kRelease,
	kRenameStoreInCache,
	kResolve,
	kRevertName,
	kScheduleAutoCommit,
	kScheduleDeactivation,
	kScope,
	kSetTransaction,
	kStart,
} from "./symbols.js";
import {makeDOMStringList} from "./types.js";
import type {TransactionMode} from "./types.js";

const kMode = Symbol("mode");
const kDurability = Symbol("durability");
const kDB = Symbol("db");
const kStartedTx = Symbol("startedTx");
const kCommitted = Symbol("committed");
const kCommitPending = Symbol("commitPending");
const kPendingRequests = Symbol("pendingRequests");
const kError = Symbol("error");
const kNeedsAbortEvent = Symbol("needsAbortEvent");
const kStoreCache = Symbol("storeCache");
const kOriginalStoreNames = Symbol("originalStoreNames");
const kOriginalIndexNames = Symbol("originalIndexNames");
const kInitialScope = Symbol("initialScope");
const kPendingOps = Symbol("pendingOps");
const kOncompleteHandler = Symbol("oncompleteHandler");
const kOnerrorHandler = Symbol("onerrorHandler");
const kOnabortHandler = Symbol("onabortHandler");

export interface IDBTransaction {
	[kMode]: TransactionMode;
	[kDurability]: string;
	[kDB]: any;

	/** Null until the scheduler starts the transaction */
	[kStartedTx]: IDBBackendTransaction | null;

	/** Off outside event dispatch, and during structuredClone */
	[kActive]: boolean;
	[kCommitted]: boolean;
	[kAborted]: boolean;
	[kCommitPending]: boolean;
	[kPendingRequests]: number;
	[kError]: DOMException | null;
	[kNeedsAbortEvent]: boolean;
	[kStoreCache]: Map<string, any>;

	/** Maps store instance → name before first rename in this transaction */
	[kOriginalStoreNames]: Map<any, string>;

	/** Maps index instance → {store, name before first rename} */
	[kOriginalIndexNames]: Map<any, {store: any; name: string}>;
	[kInitialScope]: string[];

	/** Buffered operations when backendTx is null (deferred start) */
	[kPendingOps]: Array<{
		request: IDBRequest;
		operation: (tx: IDBBackendTransaction) => any;
	}> | null;
	[kOncompleteHandler]: ((ev: Event) => void) | null;
	[kOnerrorHandler]: ((ev: Event) => void) | null;
	[kOnabortHandler]: ((ev: Event) => void) | null;
}

export class IDBTransaction extends SafeEventTarget {
	readonly [kScope]: string[]; // mutable internal list

	// IDBDatabase (avoid circular import)

	// @internal - Synchronous callback invoked during abort() before the event fires.
	//  Used by the factory to revert frontend metadata synchronously.
	[kOnSyncAbort]!: (() => void) | null;

	// @internal - Called when the transaction finishes (committed or aborted).
	//  Used by the scheduler to unblock waiting transactions.
	[kOnDone]!: (() => void) | null;

	constructor(
		db: any,
		storeNames: string[],
		mode: TransactionMode,
		backendTx: IDBBackendTransaction | null,
		durability = "default",
	) {
		super();
		this[kActive] = true;
		this[kCommitted] = false;
		this[kAborted] = false;
		this[kCommitPending] = false;
		this[kPendingRequests] = 0;
		this[kError] = null;
		this[kNeedsAbortEvent] = false;
		this[kStoreCache] = new Map();
		this[kOriginalStoreNames] = new Map();
		this[kOriginalIndexNames] = new Map();
		this[kPendingOps] = null;
		this[kOnSyncAbort] = null;
		this[kOnDone] = null;
		this[kOncompleteHandler] = null;
		this[kOnerrorHandler] = null;
		this[kOnabortHandler] = null;
		this[kDB] = db;
		this[kScope] = [...storeNames];
		this[kInitialScope] = [...storeNames];
		this[kMode] = mode;
		this[kStartedTx] = backendTx;
		this[kDurability] = durability;
		if (!backendTx) {
			this[kPendingOps] = [];
		}
	}

	get [Symbol.toStringTag](): string {
		return "IDBTransaction";
	}

	get oncomplete(): ((ev: Event) => void) | null {
		assertBrand(this, kMode);
		return this[kOncompleteHandler];
	}

	set oncomplete(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kMode);
		if (this[kOncompleteHandler]) {
			this.removeEventListener("complete", this[kOncompleteHandler]);
		}
		this[kOncompleteHandler] = handler;
		if (handler) {
			this.addEventListener("complete", handler);
		}
	}

	get onerror(): ((ev: Event) => void) | null {
		assertBrand(this, kMode);
		return this[kOnerrorHandler];
	}

	set onerror(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kMode);
		if (this[kOnerrorHandler]) {
			this.removeEventListener("error", this[kOnerrorHandler]);
		}
		this[kOnerrorHandler] = handler;
		if (handler) {
			this.addEventListener("error", handler);
		}
	}

	get onabort(): ((ev: Event) => void) | null {
		assertBrand(this, kMode);
		return this[kOnabortHandler];
	}

	set onabort(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kMode);
		if (this[kOnabortHandler]) {
			this.removeEventListener("abort", this[kOnabortHandler]);
		}
		this[kOnabortHandler] = handler;
		if (handler) {
			this.addEventListener("abort", handler);
		}
	}

	get mode(): TransactionMode {
		assertBrand(this, kMode);
		return this[kMode];
	}

	get durability(): string {
		assertBrand(this, kMode);
		return this[kDurability];
	}

	get objectStoreNames(): DOMStringList {
		return makeDOMStringList(this[kScope]);
	}

	get db(): any {
		assertBrand(this, kMode);
		return this[kDB];
	}

	get error(): DOMException | null {
		assertBrand(this, kMode);
		return this[kError];
	}

	/** @internal — how the backend stores values */
	get [kCodec](): IDBValueCodec {
		return this[kDB][kCodec];
	}

	/** @internal — only access when the transaction has started (non-null) */
	get [kBackendTx](): IDBBackendTransaction {
		return this[kStartedTx]!;
	}

	/** @internal - true if the transaction has committed or aborted */
	get [kFinished](): boolean {
		return this[kCommitted] || this[kAborted];
	}

	/**
	 * Create an IDBObjectStore accessor for this transaction.
	 */
	objectStore(name: string): any {
		assertBrand(this, kMode);
		// Spec order: finished check before scope check
		if (this[kAborted] || this[kCommitted]) {
			throw InvalidStateError("Transaction is no longer active");
		}
		if (!this[kScope].includes(name)) {
			throw new DOMException(
				`Object store "${name}" is not in this transaction's scope`,
				"NotFoundError",
			);
		}
		// Return cached instance if available (spec: same object identity)
		const cached = this[kStoreCache].get(name);
		if (cached) return cached;
		const meta = this[kDB][kGetStoreMeta](name);
		const store = new IDBObjectStore(this, meta);
		// Populate indexNames from database metadata
		const dbMeta = this[kDB][kConnection].getMetadata();
		const indexes = dbMeta.indexes.get(name) || [];
		for (const idx of indexes) {
			if (!store[kIndexNames].includes(idx.name)) {
				store[kIndexNames].push(idx.name);
			}
		}
		this[kStoreCache].set(name, store);
		return store;
	}

	/**
	 * Abort the transaction.
	 */
	abort(): void {
		assertBrand(this, kMode);
		if (this[kCommitted] || this[kAborted] || this[kCommitPending]) {
			throw InvalidStateError("Transaction already finished");
		}
		this[kAborted] = true;
		this[kActive] = false;
		if (this[kStartedTx]) {
			this[kStartedTx].abort();
		}
		revertRenames(this);
		// Invoke synchronous metadata revert (e.g. factory marks stores as deleted)
		this[kOnSyncAbort]?.();
		// Clear buffered ops — they'll never execute
		if (this[kPendingOps]) {
			this[kPendingRequests] -= this[kPendingOps].length;
			this[kPendingOps] = null;
		}

		this[kError] = AbortError("Transaction was aborted");

		if (this.mode === ("versionchange" as TransactionMode)) {
			// Spec: abort event fires after abort() returns and after one level
			// of microtasks, so code after abort() AND Promise.resolve().then()
			// still see request.transaction and db[kUpgradeTx] set.
			// Double-nested microtask ensures the abort event fires within the
			// same macrotask's microtask checkpoint (no other setTimeout
			// callbacks can interleave).
			queueMicrotask(() => {
				queueMicrotask(() => {
					this.dispatchEvent(
						new Event("abort", {bubbles: true, cancelable: false}),
					);
					this[kOnDone]?.();
				});
			});
		} else {
			// Spec: the abort event fires from a queued task, so code after
			// `tx.abort()` runs before `onabort` (matching the versionchange
			// branch above and kAbortWithError, which already defer).
			queueMicrotask(() => {
				this.dispatchEvent(
					new Event("abort", {bubbles: true, cancelable: false}),
				);
				this[kOnDone]?.();
			});
		}
	}

	/**
	 * Explicitly commit the transaction.
	 */
	commit(): void {
		assertBrand(this, kMode);
		if (this[kCommitted] || this[kAborted] || this[kCommitPending]) {
			throw InvalidStateError("Transaction already finished");
		}
		if (!this[kActive]) {
			throw InvalidStateError("Transaction is not active");
		}
		this[kActive] = false;
		this[kCommitPending] = true;
		if (this[kPendingRequests] === 0) {
			if (!this[kStartedTx]) return; // Deferred — will commit after _start
			// Spec: commit is asynchronous — double-nested microtask so
			// EventWatcher promise chains have time to register listeners.
			queueMicrotask(() => {
				queueMicrotask(() => {
					if (!this[kAborted] && !this[kCommitted]) {
						doCommit(this);
					}
				});
			});
		}
	}

	/** @internal - Start a deferred transaction (called by scheduler). */
	[kStart](backendTx: IDBBackendTransaction): void {
		this[kStartedTx] = backendTx;
		const ops = this[kPendingOps];
		this[kPendingOps] = null;
		if (ops) {
			for (const {request, operation} of ops) {
				executeOp(this, request, operation);
			}
		}
		// Reschedule auto-commit (may have been skipped due to null backendTx)
		maybeAutoCommit(this);
	}

	/** @internal - Update store cache when a store is renamed */
	[kRenameStoreInCache](oldName: string, newName: string, store: any): void {
		this[kStoreCache].delete(oldName);
		this[kStoreCache].set(newName, store);
		// Record original name only on first rename
		if (!this[kOriginalStoreNames].has(store)) {
			this[kOriginalStoreNames].set(store, oldName);
		}
	}

	/** @internal - Record an index rename for abort reversion */
	[kRecordIndexRename](
		index: any,
		store: any,
		oldName: string,
		_newName: string,
	): void {
		// Record original name only on first rename
		if (!this[kOriginalIndexNames].has(index)) {
			this[kOriginalIndexNames].set(index, {store, name: oldName});
		}
	}

	// @internal - Abort with a specific error (for async constraint violations).
	// Defers the abort event until all pending requests have fired their errors,
	// matching the spec ordering: request errors first, then abort event.
	[kAbortWithError](error: DOMException): void {
		if (this[kCommitted] || this[kAborted]) return;
		this[kAborted] = true;
		this[kActive] = false;
		if (this[kStartedTx]) {
			this[kStartedTx].abort();
		}
		revertRenames(this);
		this[kOnSyncAbort]?.();
		// Clear buffered ops
		if (this[kPendingOps]) {
			this[kPendingRequests] -= this[kPendingOps].length;
			this[kPendingOps] = null;
		}
		this[kError] = error;
		if (this[kPendingRequests] > 0) {
			// Pending requests will fire their error events first.
			// The abort event fires when the last one settles.
			this[kNeedsAbortEvent] = true;
		} else {
			// Defer abort event by one microtask so that promise chains
			// listening for 'error' have time to set up their 'abort' listener.
			queueMicrotask(() => {
				this.dispatchEvent(
					new Event("abort", {bubbles: true, cancelable: false}),
				);
				this[kOnDone]?.();
			});
		}
	}

	/** @internal - Execute a request within this transaction */
	[kExecuteRequest](
		request: IDBRequest,
		operation: (tx: IDBBackendTransaction) => any,
	): IDBRequest {
		// `kCommitPending` gates requests too: after an explicit commit() the
		// transaction is "committing" and must reject new requests, even though
		// `kActive` is briefly set true again while a pending request's event
		// dispatches. Checking only `kActive` let a handler enqueue work after
		// commit() (spec: TransactionInactiveError).
		if (!this[kActive] || this[kCommitPending]) {
			throw TransactionInactiveError("Transaction is not active");
		}

		request[kSetTransaction](this);
		// Set parent for event bubbling: request → transaction → database
		(request as any)[kParent] = this;
		this[kPendingRequests]++;

		if (!this[kStartedTx]) {
			// Transaction not yet started (deferred by scheduler) — buffer
			this[kPendingOps]!.push({request, operation});
			return request;
		}

		executeOp(this, request, operation);
		return request;
	}

	/** @internal - Deactivate the transaction (end of upgradeneeded) */
	[kDeactivate](): void {
		this[kActive] = false;
	}

	/** @internal - Reactivate after upgradeneeded for auto-commit */
	[kScheduleAutoCommit](): void {
		queueMicrotask(() => {
			if (
				!this[kAborted] && !this[kCommitted] && this[kPendingRequests] === 0
			) {
				if (!this[kStartedTx]) return; // Deferred — _start will trigger
				doCommit(this);
			}
		});
	}

	/** Hold the transaction open (e.g. during cursor iteration). */
	[kHoldOpen](): void {
		this[kPendingRequests]++;
	}

	/** Release a hold, allowing auto-commit when all pending work is done. */
	[kRelease](): void {
		this[kPendingRequests]--;
		if (this[kAborted]) {
			maybeFireDeferredAbort(this);
		} else {
			maybeAutoCommit(this);
		}
	}

	// @internal - Schedule deactivation after all microtasks from the current
	// event dispatch settle. Double-nested so Promise.resolve().then() in
	// handlers still sees active, but setTimeout(0) sees inactive.
	[kScheduleDeactivation](): void {
		queueMicrotask(() => {
			queueMicrotask(() => {
				if (!this[kCommitted] && !this[kAborted]) {
					this[kActive] = false;
				}
			});
		});
	}
}

function revertRenames(transaction: IDBTransaction): void {
	// Nothing renamed (the common case — only versionchange txns rename):
	// don't touch the backend at all. Avoids a needless getMetadata() that
	// would throw if the connection's handle is already gone.
	if (
		transaction[kOriginalStoreNames].size === 0 &&
		transaction[kOriginalIndexNames].size === 0
	) {
		return;
	}
	// After backend abort, metadata reflects pre-transaction state.
	// Only revert names for pre-existing stores/indexes (not created in this tx).
	const meta = transaction[kDB][kConnection].getMetadata();

	// Revert index renames — only for indexes that existed before this tx
	const indexNames = transaction[kOriginalIndexNames];
	for (const [index, {store, name: originalName}] of indexNames) {
		const storeOrigName = transaction[kOriginalStoreNames].has(store)
			? transaction[kOriginalStoreNames].get(store)!
			: store.name;
		// Check if the index existed in the backend's reverted state
		const storeIndexes = meta.indexes.get(storeOrigName) || [];
		const indexExisted = storeIndexes.some((i: any) => i.name === originalName);
		if (!indexExisted) continue;
		const currentName = index.name;
		if (currentName === originalName) continue;
		index[kRevertName](originalName);
		const idxNames: string[] = store[kIndexNames];
		const pos = idxNames.indexOf(currentName);
		if (pos >= 0) idxNames[pos] = originalName;
	}
	// Revert store renames — only for pre-existing stores
	for (const [store, originalName] of transaction[kOriginalStoreNames]) {
		if (!transaction[kInitialScope].includes(originalName)) continue;
		const currentName = store.name;
		if (currentName === originalName) continue;
		store[kRevertName](originalName);
		const pos = transaction[kScope].indexOf(currentName);
		if (pos >= 0) transaction[kScope][pos] = originalName;
		transaction[kStoreCache].delete(currentName);
		transaction[kStoreCache].set(originalName, store);
	}
	transaction[kDB][kRefreshStoreNames]();
}

function executeOp(
	transaction: IDBTransaction,
	request: IDBRequest,
	operation: (tx: IDBBackendTransaction) => any,
): void {
	// Execute synchronously (memory/SQLite backends are sync)
	try {
		const result = operation(transaction[kStartedTx]!);
		// Fire success as a macrotask (IDB spec: events fire as tasks)
		setTimeout(() => {
			transaction[kPendingRequests]--;
			if (transaction[kAborted]) {
				// Transaction was aborted — fire error event with AbortError
				request[kReject](AbortError("Transaction was aborted"));
				maybeFireDeferredAbort(transaction);
				return;
			}
			// Spec: transaction is active during event dispatch
			transaction[kActive] = true;
			const hadError = request[kResolve](result);
			// Deactivate after microtask checkpoint so Promise.resolve().then()
			// in handlers still sees active, but setTimeout(0) sees inactive.
			transaction[kScheduleDeactivation]();
			if (
				hadError &&
				!transaction[kAborted] &&
				!transaction[kCommitted] &&
				!transaction[kCommitPending]
			) {
				// Exception thrown during success dispatch → abort
				// (but not if commit() was explicitly called)
				transaction[kAbortWithError](
					AbortError("An exception was thrown in an event handler"),
				);
			} else if (
				transaction[kCommitPending] && transaction[kPendingRequests] === 0
			) {
				doCommit(transaction);
			} else {
				maybeAutoCommit(transaction);
			}
		});
	} catch (error) {
		setTimeout(() => {
			transaction[kPendingRequests]--;
			if (transaction[kAborted]) {
				// Transaction was already aborted — fire error on request
				request[kReject](AbortError("Transaction was aborted"));
				maybeFireDeferredAbort(transaction);
				return;
			}
			const domError = error instanceof DOMException
				? error
				: new DOMException(String(error), "UnknownError");
			// Spec: transaction is active during event dispatch
			transaction[kActive] = true;
			const prevented = request[kReject](domError);
			// Deactivate after microtask checkpoint
			transaction[kScheduleDeactivation]();
			if (
				request[kLastDispatchHadError] &&
				!transaction[kAborted] &&
				!transaction[kCommitted] &&
				!transaction[kCommitPending]
			) {
				// Exception thrown during error dispatch → abort with AbortError
				transaction[kAbortWithError](
					AbortError("An exception was thrown in an event handler"),
				);
			} else if (prevented) {
				// preventDefault() was called — transaction continues
				if (
					transaction[kCommitPending] && transaction[kPendingRequests] === 0
				) {
					// Defer commit by one microtask so that promise chains
					// listening for 'error' have time to set up their 'complete' listener.
					queueMicrotask(() => {
						if (!transaction[kAborted] && !transaction[kCommitted]) {
							doCommit(transaction);
						}
					});
				} else {
					maybeAutoCommit(transaction);
				}
			} else if (!transaction[kAborted] && !transaction[kCommitted]) {
				// Abort the transaction, deferring the abort event
				// until all pending requests have fired their errors
				transaction[kAbortWithError](domError);
			}
		});
	}
}

function maybeFireDeferredAbort(transaction: IDBTransaction): void {
	if (transaction[kNeedsAbortEvent] && transaction[kPendingRequests] === 0) {
		transaction[kNeedsAbortEvent] = false;
		transaction.dispatchEvent(
			new Event("abort", {bubbles: true, cancelable: false}),
		);
		transaction[kOnDone]?.();
	}
}

function maybeAutoCommit(transaction: IDBTransaction): void {
	if (
		transaction[kPendingRequests] === 0 &&
		!transaction[kCommitted] &&
		!transaction[kAborted]
	) {
		if (!transaction[kStartedTx]) return; // Deferred — _start will trigger
		// Double-nested microtask: ensures auto-commit runs after promise
		// continuations from EventWatcher/promiseForRequest chains settle.
		// Since events fire as macrotasks (via setTimeout), these microtasks
		// run within that macrotask's microtask checkpoint — after promise
		// chains but before the event loop yields to timers.
		queueMicrotask(() => {
			if (
				transaction[kPendingRequests] === 0 &&
				!transaction[kCommitted] &&
				!transaction[kAborted]
			) {
				queueMicrotask(() => {
					if (
						transaction[kPendingRequests] === 0 &&
						!transaction[kCommitted] &&
						!transaction[kAborted]
					) {
						doCommit(transaction);
					}
				});
			}
		});
	}
}

function doCommit(transaction: IDBTransaction): void {
	if (transaction[kAborted] || transaction[kCommitted]) return; // Safety guard
	transaction[kActive] = false;

	try {
		transaction[kStartedTx]!.commit();
	} catch (error) {
		// A failed commit ABORTS the transaction — it does not fire a
		// transaction-level `error` (that's a per-request event). Per spec,
		// set the error, roll back, and fire `abort` (bubbling). Do NOT mark
		// `kCommitted` — the transaction did not commit.
		transaction[kAborted] = true;
		transaction[kError] = error instanceof DOMException
			? error
			: new DOMException(String(error), "UnknownError");
		try {
			transaction[kStartedTx]!.abort();
		} catch (_rollbackErr) {
			// Backend may have already unwound on the failed commit.
		}
		revertRenames(transaction);
		transaction[kOnSyncAbort]?.();
		transaction.dispatchEvent(
			new Event("abort", {bubbles: true, cancelable: false}),
		);
		transaction[kOnDone]?.();
		return;
	}

	transaction[kCommitted] = true;
	transaction.dispatchEvent(
		new Event("complete", {bubbles: false, cancelable: false}),
	);
	transaction[kOnDone]?.();
}
