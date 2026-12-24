/**
 * AsyncContext for browser Service Worker bundles.
 *
 * The build aliases `@b9g/async-context`, which needs Node's
 * AsyncLocalStorage, to this module. It has two modes:
 *
 * - If the browser has a native `AsyncContext`, that is used and everything
 *   works as it does on a server.
 * - Otherwise a value is visible only while `run()` is on the stack. It is
 *   gone after the first `await` in the callback, because `await` cannot be
 *   hooked from JavaScript.
 *
 * In the second mode `get()` after an `await` returns the default value
 * (normally `undefined`). It never returns the value of another `run()`:
 * `run()` restores the previous value before it returns, and promise
 * reactions only run once the stack is empty, so no continuation can observe
 * a value that a different request put there.
 *
 * `AsyncContext.Snapshot` can carry a value over an `await` by hand.
 */

interface NativeVariable<T> {
	run<R>(value: T, fn: (...args: any[]) => R, ...args: any[]): R;
	get(): T | undefined;
}

interface NativeSnapshot {
	run<R>(fn: (...args: any[]) => R, ...args: any[]): R;
}

interface NativeAsyncContext {
	Variable: new <T>(options?: {name?: string}) => NativeVariable<T>;
	Snapshot: new () => NativeSnapshot;
}

function getNativeAsyncContext(): NativeAsyncContext | null {
	const native = (globalThis as {AsyncContext?: Partial<NativeAsyncContext>})
		.AsyncContext;
	return typeof native?.Variable === "function" &&
		typeof native.Snapshot === "function"
		? (native as NativeAsyncContext)
		: null;
}

const nativeAsyncContext = getNativeAsyncContext();

export interface AsyncVariableOptions<T> {
	/** Returned by get() when no value is set */
	defaultValue?: T;
	/** Name for debugging */
	name?: string;
}

/** Stands in for NativeVariable: holds a value while run() is on the stack */
class SyncVariable<T> implements NativeVariable<T> {
	#value: T | undefined;

	constructor() {
		this.#value = undefined;
		syncVariables.add(this as SyncVariable<unknown>);
	}

	run<R>(value: T | undefined, fn: (...args: any[]) => R, ...args: any[]): R {
		const previous = this.#value;
		this.#value = value;
		try {
			return fn(...args);
		} finally {
			this.#value = previous;
		}
	}

	get(): T | undefined {
		return this.#value;
	}
}

/** Every SyncVariable, for snapshots */
const syncVariables = new Set<SyncVariable<unknown>>();

class SyncSnapshot implements NativeSnapshot {
	#captured: Array<[SyncVariable<unknown>, unknown]>;

	constructor() {
		this.#captured = [...syncVariables].map((variable) => [
			variable,
			variable.get(),
		]);
	}

	run<R>(fn: (...args: any[]) => R, ...args: any[]): R {
		let result: () => R = () => fn(...args);
		for (const [variable, value] of this.#captured) {
			const next = result;
			result = () => variable.run(value, next);
		}
		return result();
	}
}

/** Same interface as AsyncVariable in @b9g/async-context */
export class AsyncVariable<T> {
	#variable: NativeVariable<T>;
	#defaultValue?: T;
	#name?: string;

	constructor(options?: AsyncVariableOptions<T>) {
		this.#variable = nativeAsyncContext
			? new nativeAsyncContext.Variable<T>({name: options?.name})
			: new SyncVariable<T>();
		this.#defaultValue = options?.defaultValue;
		this.#name = options?.name;
	}

	run<R, Args extends unknown[]>(
		value: T,
		fn: (...args: Args) => R,
		...args: Args
	): R {
		return this.#variable.run(value, fn, ...args);
	}

	get(): T | undefined {
		const value = this.#variable.get();
		return value !== undefined ? value : this.#defaultValue;
	}

	getStore(): T | undefined {
		return this.#variable.get();
	}

	get name(): string | undefined {
		return this.#name;
	}
}

/** Same interface as AsyncSnapshot in @b9g/async-context */
export class AsyncSnapshot {
	#snapshot: NativeSnapshot;

	constructor() {
		this.#snapshot = nativeAsyncContext
			? new nativeAsyncContext.Snapshot()
			: new SyncSnapshot();
	}

	run<R, Args extends unknown[]>(fn: (...args: Args) => R, ...args: Args): R {
		return this.#snapshot.run(fn, ...args);
	}

	static wrap<T, A extends unknown[], R>(
		fn: (this: T, ...args: A) => R,
	): (this: T, ...args: A) => R {
		const snapshot = new AsyncSnapshot();
		return function (this: T, ...args: A): R {
			return snapshot.run(() => fn.apply(this, args));
		};
	}
}

export const AsyncContext = {Variable: AsyncVariable, Snapshot: AsyncSnapshot};
export default AsyncContext;
