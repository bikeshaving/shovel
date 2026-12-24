/**
 * Stand-ins for the globals of a browser Service Worker.
 *
 * The package captures the browser's globals when it is first imported, so a
 * test file calls install() and imports the package after that. The fakes are
 * the same objects in every file, in case the files share modules.
 */

export const ORIGIN = "http://localhost";

const KEYS = [
	"addEventListener",
	"removeEventListener",
	"dispatchEvent",
	"caches",
	"clients",
	"cookieStore",
	"databases",
	"directories",
	"fetch",
	"indexedDB",
	"location",
	"loggers",
	"registration",
	"self",
	"skipWaiting",
	"BroadcastChannel",
	"DedicatedWorkerGlobalScope",
	"WorkerGlobalScope",
];

function toURL(input: RequestInfo | URL): string {
	return new URL(input instanceof Request ? input.url : input, ORIGIN).href;
}

class FakeCache {
	entries: Map<string, Response>;

	constructor() {
		this.entries = new Map();
	}

	async match(input: RequestInfo | URL): Promise<Response | undefined> {
		return this.entries.get(toURL(input))?.clone();
	}

	async put(input: RequestInfo | URL, response: Response): Promise<void> {
		this.entries.set(toURL(input), response);
	}

	async delete(input: RequestInfo | URL): Promise<boolean> {
		return this.entries.delete(toURL(input));
	}

	async keys(): Promise<Request[]> {
		return [...this.entries.keys()].map((url) => new Request(url));
	}
}

class FakeCacheStorage {
	stored: Map<string, FakeCache>;
	/** Set to make open() fail */
	error: Error | null;

	constructor() {
		this.stored = new Map();
		this.error = null;
	}

	async open(name: string): Promise<FakeCache> {
		if (this.error) throw this.error;
		let cache = this.stored.get(name);
		if (!cache) this.stored.set(name, (cache = new FakeCache()));
		return cache;
	}

	async has(name: string): Promise<boolean> {
		return this.stored.has(name);
	}

	async delete(name: string): Promise<boolean> {
		return this.stored.delete(name);
	}

	async keys(): Promise<string[]> {
		return [...this.stored.keys()];
	}
}

class FakeCookieStore {
	jar: Map<string, Record<string, unknown> & {name: string; value: string}>;

	constructor() {
		this.jar = new Map();
	}

	async get(name: string) {
		return this.jar.get(name) ?? null;
	}

	async getAll() {
		return [...this.jar.values()];
	}

	async set(cookie: {name: string; value: string}) {
		this.jar.set(cookie.name, cookie);
	}

	async delete({name}: {name: string}) {
		this.jar.delete(name);
	}
}

/** The browser's globals, as the tests can see and change them */
export const fake = {
	caches: new FakeCacheStorage(),
	cookieStore: new FakeCookieStore(),
	clients: {
		claimed: 0,
		async claim() {
			this.claimed++;
		},
	},
	registration: {scope: `${ORIGIN}/`},
	indexedDB: {},
	/** Paths and URLs the network was asked for */
	requests: [] as string[],
	/** What the network has. Anything else is a 404. */
	network: new Map<string, () => Response>(),
	listeners: new Map<string, (event: any) => void>(),
	skipped: 0,
};

const root = globalThis as unknown as Record<string, unknown>;
let saved: Map<string, PropertyDescriptor | undefined> | null = null;

const values: Record<string, unknown> = {
	caches: fake.caches,
	cookieStore: fake.cookieStore,
	clients: fake.clients,
	registration: fake.registration,
	indexedDB: fake.indexedDB,
	location: {origin: ORIGIN, href: `${ORIGIN}/sw.js`},
	fetch: async (input: RequestInfo | URL) => {
		const url = toURL(input);
		fake.requests.push(url);
		return (
			fake.network.get(url)?.() ?? new Response("Not Found", {status: 404})
		);
	},
	skipWaiting: async () => {
		fake.skipped++;
	},
	addEventListener: (type: string, listener: (event: any) => void) => {
		fake.listeners.set(type, listener);
	},
};

/** Call in beforeAll, or before importing the package */
export function install(): void {
	saved = new Map(
		KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(root, key)]),
	);
	reset();
}

/** Call in beforeEach */
export function reset(): void {
	for (const [key, value] of Object.entries(values)) {
		// As in a browser, methods can be assigned to and attributes cannot
		Object.defineProperty(
			root,
			key,
			typeof value === "function"
				? {value, writable: true, configurable: true}
				: {get: () => value, configurable: true},
		);
	}
	fake.caches.stored.clear();
	fake.caches.error = null;
	fake.cookieStore.jar.clear();
	fake.network.clear();
	fake.listeners.clear();
	fake.requests.length = 0;
	fake.clients.claimed = 0;
	fake.skipped = 0;
}

/** Call in afterAll */
export function restore(): void {
	for (const [key, descriptor] of saved!) {
		if (descriptor) {
			Object.defineProperty(root, key, descriptor);
		} else {
			delete root[key];
		}
	}
}

/** An asset manifest with these URLs. The hash stands for the content. */
export function makeManifest(files: Record<string, string>) {
	return {
		generated: "",
		config: {outDir: "dist"},
		assets: Object.fromEntries(
			Object.entries(files).map(([url, hash]) => [
				url,
				{source: url, output: url, url, hash, size: 1},
			]),
		),
	};
}
