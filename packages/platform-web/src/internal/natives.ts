/**
 * The browser's own Service Worker globals.
 *
 * ServiceWorkerGlobals.install() replaces several of them with Shovel's server
 * versions, so they are captured here, when this module is evaluated. The
 * generated entry imports it statically, which puts it before install().
 */

const scope = globalThis as unknown as ServiceWorkerGlobalScope &
	Record<string, unknown>;

/** Globals whose browser version is right for a browser worker */
const KEPT = [
	"registration",
	"clients",
	"skipWaiting",
	"indexedDB",
	"BroadcastChannel",
	"WorkerGlobalScope",
	"DedicatedWorkerGlobalScope",
] as const;

const kept = new Map<string, unknown>(KEPT.map((key) => [key, scope[key]]));

export const natives = {
	caches: scope.caches as CacheStorage | undefined,
	cookieStore: scope.cookieStore as CookieStore | undefined,
	registration: scope.registration as ServiceWorkerRegistration | undefined,
	clients: scope.clients as Clients | undefined,
	fetch: scope.fetch?.bind(globalThis),
	skipWaiting: scope.skipWaiting?.bind(globalThis),
	addEventListener: scope.addEventListener?.bind(globalThis),
};

function define(key: string, value: unknown): void {
	Object.defineProperty(globalThis, key, {
		value,
		writable: true,
		configurable: true,
		enumerable: true,
	});
}

/**
 * Make the browser's getter-only globals assignable. Assigning to
 * `self.caches`, `self.clients`, `self.registration` or `self.indexedDB`
 * throws in a real worker, and ServiceWorkerGlobals.install() assigns to them.
 */
export function unlockGlobals(): void {
	for (const key of ["caches", "clients", "registration", "indexedDB"]) {
		define(key, scope[key]);
	}
}

/**
 * Put back the globals install() replaced with server versions that do
 * nothing, or less than the browser's own.
 */
export function restoreNativeGlobals(): void {
	for (const [key, value] of kept) {
		if (value === undefined) {
			delete scope[key];
		} else {
			define(key, value);
		}
	}
}
