/**
 * IDBRequest and IDBOpenDBRequest implementations.
 */

import {assertBrand} from "./brand.js";
import {SafeEventTarget} from "./event-target.js";
import {IDBVersionChangeEvent} from "./events.js";
import {
	kFireBlocked,
	kFireUpgradeNeeded,
	kLastDispatchHadError,
	kReject,
	kResolve,
	kResolveRaw,
	kResolveWithoutEvent,
	kResolveWithVersionChange,
	kSetSource,
	kSetTransaction,
} from "./symbols.js";

export type IDBRequestReadyState = "pending" | "done";

const kResult = Symbol("result");
const kError = Symbol("error");
const kReadyState = Symbol("readyState");
const kSource = Symbol("source");
const kTransaction = Symbol("transaction");
const kOnsuccessHandler = Symbol("onsuccessHandler");
const kOnerrorHandler = Symbol("onerrorHandler");

export interface IDBRequest {
	[kResult]: any;
	[kError]: DOMException | null;
	[kReadyState]: IDBRequestReadyState;
	[kSource]: any;
	[kTransaction]: any;
	[kOnsuccessHandler]: ((ev: Event) => void) | null;
	[kOnerrorHandler]: ((ev: Event) => void) | null;
}

/**
 * IDBRequest - represents an async operation on the database.
 */
export class IDBRequest extends SafeEventTarget {
	/** @internal - true if the last dispatch had an exception thrown in a handler */
	[kLastDispatchHadError]!: boolean;

	constructor() {
		super();
		this[kResult] = undefined;
		this[kError] = null;
		this[kReadyState] = "pending";
		this[kSource] = null;
		this[kTransaction] = null;
		this[kOnsuccessHandler] = null;
		this[kOnerrorHandler] = null;
		this[kLastDispatchHadError] = false;
	}

	get [Symbol.toStringTag](): string {
		return "IDBRequest";
	}

	get onsuccess(): ((ev: Event) => void) | null {
		assertBrand(this, kReadyState);
		return this[kOnsuccessHandler];
	}

	set onsuccess(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kReadyState);
		if (this[kOnsuccessHandler]) {
			this.removeEventListener("success", this[kOnsuccessHandler]);
		}
		this[kOnsuccessHandler] = handler;
		if (handler) {
			this.addEventListener("success", handler);
		}
	}

	get onerror(): ((ev: Event) => void) | null {
		assertBrand(this, kReadyState);
		return this[kOnerrorHandler];
	}

	set onerror(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kReadyState);
		if (this[kOnerrorHandler]) {
			this.removeEventListener("error", this[kOnerrorHandler]);
		}
		this[kOnerrorHandler] = handler;
		if (handler) {
			this.addEventListener("error", handler);
		}
	}

	get result(): any {
		assertBrand(this, kReadyState);
		if (this[kReadyState] === "pending") {
			throw new DOMException(
				"The request has not finished",
				"InvalidStateError",
			);
		}
		return this[kResult];
	}

	get error(): DOMException | null {
		assertBrand(this, kReadyState);
		if (this[kReadyState] === "pending") {
			throw new DOMException(
				"The request has not finished",
				"InvalidStateError",
			);
		}
		return this[kError];
	}

	get readyState(): IDBRequestReadyState {
		assertBrand(this, kReadyState);
		return this[kReadyState];
	}

	get source(): any {
		assertBrand(this, kReadyState);
		return this[kSource];
	}

	get transaction(): any {
		assertBrand(this, kReadyState);
		return this[kTransaction];
	}

	/** @internal */
	[kSetSource](source: any): void {
		this[kSource] = source;
	}

	/** @internal */
	[kSetTransaction](txn: any): void {
		this[kTransaction] = txn;
	}

	/** @internal - Set result without firing events (for upgradeneeded) */
	[kResolveWithoutEvent](result: any): void {
		this[kReadyState] = "done";
		this[kResult] = result;
		this[kError] = null;
	}

	/** @internal - Set result without firing events (base for subclass event dispatch) */
	[kResolveRaw](result: any): void {
		this[kReadyState] = "done";
		this[kResult] = result;
		this[kError] = null;
	}

	// @internal - Resolve the request with a result.
	// Returns true if an exception was thrown during dispatch.
	[kResolve](result: any): boolean {
		// Guard: if already rejected (e.g., abort handler fired first), skip
		if (this[kError] !== null) return false;
		this[kReadyState] = "done";
		this[kResult] = result;
		const event = new Event("success", {bubbles: false, cancelable: false});
		this.dispatchEvent(event);
		return !!(event as any)._dispatchHadError;
	}

	// @internal - Reject the request with an error.
	// Returns true if preventDefault() was called and no exception was thrown.
	[kReject](error: DOMException): boolean {
		this[kReadyState] = "done";
		this[kError] = error;
		this[kResult] = undefined;
		const event = new Event("error", {bubbles: true, cancelable: true});
		this.dispatchEvent(event);
		this[kLastDispatchHadError] = !!(event as any)._dispatchHadError;
		// Spec: if an exception was thrown during dispatch, treat as not prevented
		if (this[kLastDispatchHadError]) return false;
		return event.defaultPrevented;
	}
}

const kOnblockedHandler = Symbol("onblockedHandler");
const kOnupgradeneededHandler = Symbol("onupgradeneededHandler");

export interface IDBOpenDBRequest {
	[kOnblockedHandler]: ((ev: Event) => void) | null;
	[kOnupgradeneededHandler]: ((ev: IDBVersionChangeEvent) => void) | null;
}

/**
 * IDBOpenDBRequest - result of IDBFactory.open() or IDBFactory.deleteDatabase()
 */
export class IDBOpenDBRequest extends IDBRequest {
	constructor() {
		super();
		this[kOnblockedHandler] = null;
		this[kOnupgradeneededHandler] = null;
	}

	get [Symbol.toStringTag](): string {
		return "IDBOpenDBRequest";
	}

	get onblocked(): ((ev: Event) => void) | null {
		assertBrand(this, kOnblockedHandler);
		return this[kOnblockedHandler];
	}

	set onblocked(handler: ((ev: Event) => void) | null) {
		assertBrand(this, kOnblockedHandler);
		if (this[kOnblockedHandler]) {
			this.removeEventListener("blocked", this[kOnblockedHandler]);
		}
		this[kOnblockedHandler] = handler;
		if (handler) {
			this.addEventListener("blocked", handler as EventListener);
		}
	}

	get onupgradeneeded(): ((ev: IDBVersionChangeEvent) => void) | null {
		assertBrand(this, kOnblockedHandler);
		return this[kOnupgradeneededHandler];
	}

	set onupgradeneeded(handler: ((ev: IDBVersionChangeEvent) => void) | null) {
		assertBrand(this, kOnblockedHandler);
		if (this[kOnupgradeneededHandler]) {
			this.removeEventListener(
				"upgradeneeded",
				this[kOnupgradeneededHandler] as EventListener,
			);
		}
		this[kOnupgradeneededHandler] = handler;
		if (handler) {
			this.addEventListener("upgradeneeded", handler as EventListener);
		}
	}

	/** @internal - Resolve with IDBVersionChangeEvent (for deleteDatabase success) */
	[kResolveWithVersionChange](result: any, oldVersion: number): void {
		(this as any)[kResolveRaw](result);
		this.dispatchEvent(
			new IDBVersionChangeEvent("success", {
				oldVersion,
				newVersion: null as any,
			}),
		);
	}

	/** @internal - Returns true if an exception was thrown during dispatch. */
	[kFireUpgradeNeeded](oldVersion: number, newVersion: number): boolean {
		const event = new IDBVersionChangeEvent("upgradeneeded", {
			oldVersion,
			newVersion,
		});
		this.dispatchEvent(event);
		return !!(event as any)._dispatchHadError;
	}

	/** @internal */
	[kFireBlocked](oldVersion: number, newVersion: number | null): void {
		this.dispatchEvent(
			new IDBVersionChangeEvent("blocked", {oldVersion, newVersion}),
		);
	}
}
