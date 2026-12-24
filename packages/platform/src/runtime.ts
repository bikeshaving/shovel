/**
 * ServiceWorker Runtime - Complete ServiceWorker API Implementation
 *
 * This module provides the complete ServiceWorker runtime environment for Shovel:
 * - Cookie Store API (RequestCookieStore for per-request cookie management)
 * - Base Event Classes (ExtendableEvent, FetchEvent, InstallEvent, ActivateEvent)
 * - ServiceWorker API Type Shims (Client, Clients, ServiceWorkerRegistration, etc.)
 * - ServiceWorkerGlobals (installs ServiceWorker globals onto any JavaScript runtime)
 *
 * Based on: https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API#interfaces
 */

import {AsyncContext} from "@b9g/async-context";
import {InternalServerError, isHTTPError} from "@b9g/http-errors";
import {getConsoleSink, getLogger} from "@logtape/logtape";
// Re-exported for generated worker entries: a bare "@logtape/logtape" import
// in generated code resolves from the user's project root, where it is only
// a transitive dependency (fails under pnpm-isolated/Yarn-PnP layouts).
export {getLogger} from "@logtape/logtape";
import {CustomDirectoryStorage, type DirectoryStorage} from "@b9g/filesystem";
import {type Cache, CustomCacheStorage} from "@b9g/cache";
import {handleCacheResponse, PostMessageCache} from "@b9g/cache/postmessage";
import {
	deliverBroadcastMessage,
	setBroadcastChannelBackend,
	setBroadcastChannelRelay,
	ShovelBroadcastChannel,
} from "./internal/broadcast-channel.js";
import type {BroadcastChannelBackend} from "./internal/broadcast-channel-backend.js";

// ============================================================================
// Cookie Store API Implementation
// https://cookiestore.spec.whatwg.org/
// ============================================================================

// Extend the incomplete global CookieListItem with missing properties
// TypeScript's lib.dom.d.ts only has name? and value?, but the spec includes all cookie attributes
declare global {
	interface CookieListItem {
		domain?: string;
		path?: string;
		expires?: number;
		secure?: boolean;
		sameSite?: CookieSameSite;
		partitioned?: boolean;
		httpOnly?: boolean;
	}

	// Server-side extension: the Cookie Store API has no HttpOnly attribute
	// because browsers never expose such cookies to scripts, but a server
	// setting cookies needs to be able to mark them HttpOnly
	interface CookieInit {
		httpOnly?: boolean;
	}
}

// Create and export local type aliases that reference the (now-complete) global types
export type CookieSameSite = globalThis.CookieSameSite;
export type CookieInit = globalThis.CookieInit;
export type CookieStoreGetOptions = globalThis.CookieStoreGetOptions;
export type CookieStoreDeleteOptions = globalThis.CookieStoreDeleteOptions;
export type CookieListItem = globalThis.CookieListItem;
export type CookieList = CookieListItem[];

/**
 * Parse Cookie header value into key-value pairs
 * Cookie: name=value; name2=value2
 */
export function parseCookieHeader(cookieHeader: string): Map<string, string> {
	const cookies = new Map<string, string>();
	if (!cookieHeader) return cookies;

	const pairs = cookieHeader.split(/;\s*/);
	for (const pair of pairs) {
		const [name, ...valueParts] = pair.split("=");
		if (name) {
			const value = valueParts.join("="); // Handle values with = in them
			cookies.set(name.trim(), decodeURIComponent(value || ""));
		}
	}

	return cookies;
}

/**
 * Serialize cookie into Set-Cookie header value
 */
export function serializeCookie(cookie: CookieInit): string {
	let header = `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}`;

	if (cookie.expires != null) {
		const date = new Date(cookie.expires);
		header += `; Expires=${date.toUTCString()}`;
	}

	if (cookie.domain) {
		header += `; Domain=${cookie.domain}`;
	}

	if (cookie.path) {
		header += `; Path=${cookie.path}`;
	} else {
		header += "; Path=/";
	}

	if (cookie.sameSite) {
		header += `; SameSite=${cookie.sameSite.charAt(0).toUpperCase() + cookie.sameSite.slice(1)}`;
	} else {
		header += "; SameSite=Strict";
	}

	if (cookie.partitioned) {
		header += "; Partitioned";
	}

	if (cookie.httpOnly) {
		header += "; HttpOnly";
	}

	// Secure is implied for all cookies in this implementation
	header += "; Secure";

	return header;
}

/**
 * Parse Set-Cookie header into CookieListItem
 */
export function parseSetCookieHeader(setCookieHeader: string): CookieListItem {
	const parts = setCookieHeader.split(/;\s*/);
	const [nameValue, ...attributes] = parts;
	const [name, ...valueParts] = nameValue.split("=");
	const value = valueParts.join("=");

	const cookie: CookieListItem = {
		name: decodeURIComponent(name.trim()),
		value: decodeURIComponent(value || ""),
	};

	for (const attr of attributes) {
		const [key, ...attrValueParts] = attr.split("=");
		const attrKey = key.trim().toLowerCase();
		const attrValue = attrValueParts.join("=").trim();

		switch (attrKey) {
			case "expires":
				cookie.expires = new Date(attrValue).getTime();
				break;
			case "max-age":
				cookie.expires = Date.now() + parseInt(attrValue, 10) * 1000;
				break;
			case "domain":
				cookie.domain = attrValue;
				break;
			case "path":
				cookie.path = attrValue;
				break;
			case "secure":
				cookie.secure = true;
				break;
			case "samesite":
				cookie.sameSite = attrValue.toLowerCase() as CookieSameSite;
				break;
			case "partitioned":
				cookie.partitioned = true;
				break;
			case "httponly":
				cookie.httpOnly = true;
				break;
		}
	}

	return cookie;
}

const kCookies = Symbol("cookies");
const kChanges = Symbol("changes");

export interface RequestCookieStore {
	[kCookies]: Map<string, CookieListItem>;
	[kChanges]: Map<string, CookieInit | null>; // null = deleted
}

/**
 * RequestCookieStore - Cookie Store implementation for ServiceWorker contexts
 *
 * This implementation:
 * - Reads cookies from the incoming Request's Cookie header
 * - Tracks changes (set/delete operations)
 * - Exports changes as Set-Cookie headers for the Response
 *
 * It follows the Cookie Store API spec but is designed for server-side
 * request handling rather than browser contexts.
 */
export class RequestCookieStore extends EventTarget {
	// Event handler for cookie changes (spec compliance)
	onchange: ((this: RequestCookieStore, ev: Event) => any) | null;

	constructor(request?: Request) {
		super();
		// Not enumerable, so that logging the store, or an object holding it,
		// doesn't print session tokens
		Object.defineProperty(this, kCookies, {value: new Map()});
		Object.defineProperty(this, kChanges, {value: new Map()});
		this.onchange = null;

		// Parse initial cookies from request
		if (request) {
			const cookieHeader = request.headers.get("cookie");
			if (cookieHeader) {
				const parsed = parseCookieHeader(cookieHeader);
				for (const [name, value] of parsed) {
					this[kCookies].set(name, {name, value});
				}
			}
		}
	}

	async get(
		nameOrOptions: string | CookieStoreGetOptions,
	): Promise<CookieListItem | null> {
		const name = typeof nameOrOptions === "string"
			? nameOrOptions
			: nameOrOptions.name;

		if (!name) {
			throw new TypeError("Cookie name is required");
		}

		// Check changes first (for set/delete operations)
		if (this[kChanges].has(name)) {
			const change = this[kChanges].get(name);
			if (change == null) return null;
			return {
				name: change.name,
				value: change.value,
				domain: change.domain ?? undefined,
				path: change.path,
				expires: change.expires ?? undefined,
				sameSite: change.sameSite,
				partitioned: change.partitioned,
				httpOnly: change.httpOnly,
			};
		}

		return this[kCookies].get(name) || null;
	}

	async getAll(
		nameOrOptions?: string | CookieStoreGetOptions,
	): Promise<CookieList> {
		const name = typeof nameOrOptions === "string"
			? nameOrOptions
			: nameOrOptions?.name;

		const result: CookieList = [];

		// Collect all cookies (original + changes)
		const allNames = new Set([
			...this[kCookies].keys(),
			...this[kChanges].keys(),
		]);

		for (const cookieName of allNames) {
			if (name && cookieName !== name) continue;

			if (
				this[kChanges].has(cookieName) &&
				this[kChanges].get(cookieName) === null
			) {
				continue;
			}

			const cookie = await this.get(cookieName);
			if (cookie) {
				result.push(cookie);
			}
		}

		return result;
	}

	async set(nameOrOptions: string | CookieInit, value?: string): Promise<void> {
		let cookie: CookieInit;

		if (typeof nameOrOptions === "string") {
			if (value === undefined) {
				throw new TypeError("Cookie value is required");
			}
			cookie = {name: nameOrOptions, value, path: "/", sameSite: "strict"};
		} else {
			cookie = {path: "/", sameSite: "strict", ...nameOrOptions};
		}

		// Validate cookie size (spec: 4096 bytes combined)
		const size = cookie.name.length + cookie.value.length;
		if (size > 4096) {
			throw new TypeError(
				`Cookie name+value too large: ${size} bytes (max 4096)`,
			);
		}

		this[kChanges].set(cookie.name, cookie);
	}

	async delete(
		nameOrOptions: string | CookieStoreDeleteOptions,
	): Promise<void> {
		const name = typeof nameOrOptions === "string"
			? nameOrOptions
			: nameOrOptions.name;

		if (!name) {
			throw new TypeError("Cookie name is required");
		}

		this[kChanges].set(name, null);
	}

	/**
	 * Get Set-Cookie headers for all changes
	 * This should be called when constructing the Response
	 */
	getSetCookieHeaders(): string[] {
		const headers: string[] = [];

		for (const [name, change] of this[kChanges]) {
			if (change === null) {
				// Delete cookie by setting expires to past date
				headers.push(serializeCookie({name, value: "", expires: 0, path: "/"}));
			} else {
				headers.push(serializeCookie(change));
			}
		}

		return headers;
	}

	hasChanges(): boolean {
		return this[kChanges].size > 0;
	}

	clearChanges(): void {
		this[kChanges].clear();
	}
}

import {
	configure,
	type Logger,
	type LogLevel as LogTapeLevel,
} from "@logtape/logtape";

// ============================================================================
// Logger Storage API
// ============================================================================

/**
 * Logger storage interface for accessing loggers by category path.
 * Uses array signature (matching LogTape) to allow future options parameter.
 */
export interface LoggerStorage {
	/**
	 * Get a logger by category path (sync)
	 * @example const logger = self.loggers.get(["app"])
	 * @example const logger = self.loggers.get(["app", "db"])
	 */
	get(categories: string[]): Logger;
}

/**
 * Factory function type for creating loggers (sync).
 */
export type LoggerFactory = (categories: string[]) => Logger;

const kLoggerFactory = Symbol("factory");

export interface CustomLoggerStorage {
	[kLoggerFactory]: LoggerFactory;
}

/**
 * Custom logger storage implementation that wraps a factory function
 */
export class CustomLoggerStorage implements LoggerStorage {
	constructor(factory: LoggerFactory) {
		this[kLoggerFactory] = factory;
	}

	get(categories: string[]): Logger {
		return this[kLoggerFactory](categories);
	}
}

// ============================================================================
// Database Storage API
// ============================================================================

// Import Database type only - runtime import is done lazily in createDatabaseFactory
import type {Database} from "@b9g/zen";

/**
 * Database configuration from shovel.json.
 * Uses the unified impl pattern like directories and caches.
 */
export interface DatabaseConfig {
	/** Reified implementation (driver class from build-time code generation) */
	impl?: new (url: string, options?: any) => any;

	/** Database connection URL */
	url?: string;

	/** Additional driver-specific options */
	[key: string]: unknown;
}

/**
 * Upgrade event passed to onUpgrade callback during database.open().
 */
export interface DatabaseUpgradeEvent {
	/** The database being upgraded */
	db: Database;

	/** Previous database version (0 if new) */
	oldVersion: number;

	/** Target version being opened */
	newVersion: number;

	/** Register a promise that must complete before open() resolves */
	waitUntil(promise: Promise<unknown>): void;
}

/**
 * Factory function type for creating database drivers.
 * Returns the Database instance and a close function.
 */
export type DatabaseFactory = (name: string) => Promise<{
	db: Database;
	close: () => Promise<void>;
}>;

interface ZenDBConnection {
	version: number;

	/** Settles once the database is open and its migrations have run */
	opened: Promise<{db: Database; close: () => Promise<void>}>;

	/** Set when `opened` resolves, for the synchronous databases.get() */
	db?: Database;
}

const kDatabaseFactory = Symbol("factory");
const kConnections = Symbol("connections");

export interface ZenDBFactory {
	[kDatabaseFactory]: DatabaseFactory;
	[kConnections]: Map<string, ZenDBConnection>;
}

/**
 * ZenDBFactory implements `self.zenDB`, which opens the databases configured in
 * shovel.json. It is modelled on `self.indexedDB`, with promises for requests.
 *
 * @example
 * ```typescript
 * // In activate handler - open the database, running migrations
 * self.addEventListener("activate", (event) => {
 *   event.waitUntil(
 *     self.zenDB.open("main", 2, (e) => {
 *       e.waitUntil(runMigrations(e));
 *     })
 *   );
 * });
 *
 * // In request handlers - the same connection, at the version it is open at
 * router.route("/users").get(async () => {
 *   const db = await self.zenDB.open("main");
 *   return Response.json(await db.all(Users)`WHERE active = ${true}`);
 * });
 * ```
 */
export class ZenDBFactory {
	constructor(factory: DatabaseFactory) {
		this[kDatabaseFactory] = factory;
		this[kConnections] = new Map();
	}

	/**
	 * Open a database, running migrations if its stored version is older.
	 *
	 * Each worker has one connection per name, which every call shares. Without
	 * a version, resolves to the connection that is already open or opening.
	 *
	 * @throws {TypeError} if the version is not a positive integer
	 * @throws {DOMException} VersionError if the database is open at another
	 * version, InvalidStateError if it is not open and no version is given
	 */
	async open(
		name: string,
		version?: number,
		onUpgrade?: (event: DatabaseUpgradeEvent) => void,
	): Promise<Database> {
		if (
			version !== undefined && (!Number.isSafeInteger(version) || version < 1)
		) {
			throw new TypeError(
				`Database version must be a positive integer, got ${String(version)}`,
			);
		}

		const existing = this[kConnections].get(name);
		if (existing) {
			if (version !== undefined && version !== existing.version) {
				throw new DOMException(
					`Database "${name}" is open at version ${existing.version}, not ${version}. ` +
						"Close it before opening another version.",
					"VersionError",
				);
			}
			return (await existing.opened).db;
		}

		if (version === undefined) {
			throw new DOMException(
				`Database "${name}" has not been opened. ` +
					`Call self.zenDB.open("${name}", version) in your activate handler first.`,
				"InvalidStateError",
			);
		}

		const connection: ZenDBConnection = {
			version,
			opened: openDatabase(this[kDatabaseFactory], name, version, onUpgrade),
		};
		this[kConnections].set(name, connection);
		try {
			const {db} = await connection.opened;
			connection.db = db;
			return db;
		} catch (err) {
			// Let the next call try again
			if (this[kConnections].get(name) === connection) {
				this[kConnections].delete(name);
			}
			throw err;
		}
	}

	/** Close a database, after any open() in progress. */
	async close(name: string): Promise<void> {
		const connection = this[kConnections].get(name);
		if (!connection) {
			return;
		}

		let close: () => Promise<void>;
		try {
			({close} = await connection.opened);
		} catch (_err) {
			// Nothing to close - the error went to the open() caller
			return;
		}
		// Another close() may have got here first
		if (this[kConnections].get(name) === connection) {
			this[kConnections].delete(name);
			await close();
		}
	}

	/** Close all databases. */
	async closeAll(): Promise<void> {
		const names = Array.from(this[kConnections].keys());
		await Promise.allSettled(names.map((name) => this.close(name)));
	}
}

async function openDatabase(
	factory: DatabaseFactory,
	name: string,
	version: number,
	onUpgrade: ((event: DatabaseUpgradeEvent) => void) | undefined,
): Promise<{db: Database; close: () => Promise<void>}> {
	const {db, close} = await factory(name);

	if (onUpgrade) {
		db.addEventListener("upgradeneeded", (e: Event) => {
			const event = e as Event &
				{
					oldVersion: number;
					newVersion: number;
					waitUntil: (p: Promise<unknown>) => void;
				};
			onUpgrade({
				db,
				oldVersion: event.oldVersion,
				newVersion: event.newVersion,
				waitUntil: (p) => event.waitUntil(p),
			});
		});
	}

	// If open fails, close the driver to avoid leaking connections
	try {
		await db.open(version);
	} catch (err) {
		await close();
		throw err;
	}

	return {db, close};
}

/**
 * The interface of `self.databases`.
 *
 * @deprecated Use `self.zenDB`, a {@link ZenDBFactory}.
 */
export interface DatabaseStorage {
	/**
	 * Open a database at a specific version, running migrations if needed.
	 * If it is already open, returns it whatever its version.
	 *
	 * @deprecated Use `self.zenDB.open(name, version, onUpgrade)`.
	 */
	open(
		name: string,
		version: number,
		onUpgrade?: (event: DatabaseUpgradeEvent) => void,
	): Promise<Database>;

	/**
	 * Get an already-opened database. Throws if it hasn't been opened yet.
	 *
	 * @deprecated Use `await self.zenDB.open(name)`.
	 */
	get(name: string): Database;

	/** @deprecated Use `self.zenDB.close(name)`. */
	close(name: string): Promise<void>;

	/** @deprecated Use `self.zenDB.closeAll()`. */
	closeAll(): Promise<void>;
}

const kZenDB = Symbol("zenDB");
const kWarned = Symbol("warned");

export interface CustomDatabaseStorage {
	[kZenDB]: ZenDBFactory;
	[kWarned]: boolean;
}

/**
 * CustomDatabaseStorage implements `self.databases` on top of `self.zenDB`, so
 * the two share their connections. Its first use logs a deprecation warning.
 *
 * @deprecated Use {@link ZenDBFactory}.
 */
export class CustomDatabaseStorage implements DatabaseStorage {
	constructor(factory: DatabaseFactory | ZenDBFactory) {
		this[kZenDB] = factory instanceof ZenDBFactory
			? factory
			: new ZenDBFactory(factory);
		this[kWarned] = false;
	}

	async open(
		name: string,
		version: number,
		onUpgrade?: (event: DatabaseUpgradeEvent) => void,
	): Promise<Database> {
		warnDatabasesDeprecated(this);
		const zenDB = this[kZenDB];
		return zenDB[kConnections].has(name)
			? zenDB.open(name)
			: zenDB.open(name, version, onUpgrade);
	}

	get(name: string): Database {
		warnDatabasesDeprecated(this);
		const db = this[kZenDB][kConnections].get(name)?.db;
		if (!db) {
			throw new Error(
				`Database "${name}" has not been opened. ` +
					`Call self.zenDB.open("${name}", version) in your activate handler first.`,
			);
		}
		return db;
	}

	async close(name: string): Promise<void> {
		warnDatabasesDeprecated(this);
		await this[kZenDB].close(name);
	}

	async closeAll(): Promise<void> {
		warnDatabasesDeprecated(this);
		await this[kZenDB].closeAll();
	}
}

function warnDatabasesDeprecated(storage: CustomDatabaseStorage): void {
	if (storage[kWarned]) {
		return;
	}
	storage[kWarned] = true;
	getLogger(["shovel", "platform"]).warn(
		"self.databases is deprecated and will be removed. Use self.zenDB: " +
			"databases.get(name) becomes await zenDB.open(name).",
	);
}

/**
 * Create a DatabaseFactory from declarative config.
 *
 * This dynamically imports the driver module at runtime, following
 * the same pattern as createDirectoryFactory and createCacheFactory.
 *
 * @param configs - The databases config from shovel.json
 * @returns An async factory function that creates databases by name
 *
 * @example
 * ```typescript
 * // In platform adapter:
 * const factory = createDatabaseFactory(config.databases);
 * return new ZenDBFactory(factory);
 * ```
 */
export function createDatabaseFactory(
	configs: Record<string, DatabaseConfig>,
): DatabaseFactory {
	return async (name: string) => {
		const config = configs[name];
		if (!config) {
			throw new Error(
				`Database "${name}" is not configured. Available databases: ${Object.keys(configs).join(", ") || "(none)"}`,
			);
		}

		const {impl, url, ...driverOptions} = config;

		if (!impl) {
			throw new Error(
				`Database "${name}" has no impl. Ensure the database module is configured in shovel.json.`,
			);
		}

		if (!url) {
			throw new Error(
				`Database "${name}" has no url. Ensure the database URL is configured.`,
			);
		}

		// Dynamically import @b9g/zen only when databases are actually used
		// try/catch tells esbuild to skip bundle-time resolution for this optional dep
		let Database;
		try {
			({Database} = await import("@b9g/zen"));
		} catch (e) {
			throw new Error(
				"@b9g/zen is required for database support. Install it with: npm install @b9g/zen",
				{cause: e},
			);
		}

		const driver = new impl(url, driverOptions);
		const db = new Database(driver);

		return {
			db,
			close: async () => {
				await driver.close();
			},
		};
	};
}

// ============================================================================
// ServiceWorker Event Constants
// ============================================================================

/** ServiceWorker-specific event types that go to registration instead of native handler */
const SERVICE_WORKER_EVENTS = [
	"fetch",
	"install",
	"activate",
	"websocketopen",
	"websocketmessage",
	"websocketclose",
] as const;

/**
 * What a fetch listener threw before anything answered the event. The request
 * then fails with it, as if it had been passed to respondWith().
 */
const fetchListenerErrors = new WeakMap<Event, {error: unknown}>();

/** Events whose async listeners are absorbed into the event's lifetime */
const WEBSOCKET_EVENTS = new Set([
	"websocketopen",
	"websocketmessage",
	"websocketclose",
]);

function isServiceWorkerEvent(type: string): boolean {
	return (SERVICE_WORKER_EVENTS as readonly string[]).includes(type);
}

// ============================================================================
// AsyncContext for per-request cookieStore
// ============================================================================

/**
 * Storage for per-request cookieStore instances
 * This enables self.cookieStore to work correctly with concurrent requests
 */
const cookieStoreStorage = new AsyncContext.Variable<RequestCookieStore>();

/**
 * Storage for tracking fetch depth to prevent infinite self-fetch loops
 * Incremented on each internal fetch, throws if limit exceeded
 */
const fetchDepthStorage = new AsyncContext.Variable<number>();
const MAX_FETCH_DEPTH = 10;

/**
 * Keys we patch on globalThis in install()
 * Used to save originals and restore them in restore()
 */
const PATCHED_KEYS = [
	"self",
	"fetch",
	"caches",
	"directories",
	"databases",
	"zenDB",
	"loggers",
	"registration",
	"clients",
	"skipWaiting",
	"addEventListener",
	"removeEventListener",
	"dispatchEvent",
	"WorkerGlobalScope",
	"DedicatedWorkerGlobalScope",
	"cookieStore",
	"BroadcastChannel",
	"indexedDB",
] as const;

type PatchedKey = (typeof PATCHED_KEYS)[number];

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Wrap a promise with a timeout
 * @param promise Promise to wrap
 * @param timeoutMs Timeout in milliseconds
 * @param errorMessage Error message if timeout occurs
 * @returns Promise that rejects if timeout occurs
 */
function promiseWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	errorMessage: string,
): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) =>
			setTimeout(() => reject(new Error(errorMessage)), timeoutMs),
		),
	]);
}

// ============================================================================
// Internal Symbols for ExtendableEvent
// ============================================================================

/** Symbol for ending dispatch phase (internal use only) */
const kEndDispatchPhase = Symbol.for("shovel.endDispatchPhase");

/** Symbol for checking if extensions are allowed (internal use only) */
const kCanExtend = Symbol.for("shovel.canExtend");

// ─── WebSocket symbols (declared early to avoid TDZ in ShovelFetchEvent) ────

/** @internal Relay interface used by ShovelFetchEvent + ShovelWebSocketConnection. */
export interface WebSocketRelay {
	send(id: string, data: string | ArrayBuffer): void;
	close(id: string, code?: number, reason?: string): void;
}

/** @internal Symbol for reading the upgrade result off a FetchEvent. */
export const kGetUpgradeResult = Symbol.for("shovel.getUpgradeResult");

/** @internal Symbol for reading a connection's persistable state. */
export const kGetConnectionState = Symbol.for("shovel.getConnectionState");

/** @internal Symbol for re-binding a relay after hibernation wake-up. */
export const kBindRelay = Symbol.for("shovel.bindRelay");

/**
 * Serializable state for a WebSocket connection — survives hibernation.
 */
export interface WebSocketConnectionState {
	id: string;
	url: string;

	/** The `data` passed to upgradeWebSocket(), already structured-cloned */
	data?: unknown;
	subscribedChannels: string[];
}

// ============================================================================
// Base Event Classes
// ============================================================================

const kPromises = Symbol("promises");
const kDispatchPhase = Symbol("dispatchPhase");
const kPendingCount = Symbol("pendingCount");

export interface ShovelExtendableEvent {
	[kPromises]: Array<Promise<any>>;
	[kDispatchPhase]: boolean;
	[kPendingCount]: number;
}

/**
 * Shovel's ExtendableEvent implementation following ServiceWorker spec.
 *
 * Standard constructor: new ShovelExtendableEvent(type) or new ShovelExtendableEvent(type, options)
 *
 * Per spec, waitUntil() can be called:
 * 1. Synchronously during event dispatch, OR
 * 2. Asynchronously if there are pending promises from prior waitUntil/respondWith calls
 *
 * See: https://github.com/w3c/ServiceWorker/issues/771
 */
export class ShovelExtendableEvent extends Event implements ExtendableEvent {
	constructor(type: string, eventInitDict?: EventInit) {
		super(type, eventInitDict);
		this[kPromises] = [];
		this[kDispatchPhase] = true; // Starts true, set to false after dispatch
		this[kPendingCount] = 0;
	}

	waitUntil(promise: Promise<any>): void {
		// Per spec: waitUntil can be called during dispatch phase OR if there are pending promises
		// See: https://w3c.github.io/ServiceWorker/#dom-extendableevent-waituntil
		if (!this[kDispatchPhase] && this[kPendingCount] === 0) {
			throw new DOMException(
				"waitUntil() must be called synchronously during event dispatch, " +
					"or while there are pending promises from respondWith()/waitUntil()",
				"InvalidStateError",
			);
		}

		// Track pending count
		this[kPendingCount]++;
		const trackedPromise = promise.finally(() => {
			this[kPendingCount]--;
		});

		// Attach catch handler to input promise to suppress unhandled rejection logging
		trackedPromise.catch(() => {});

		// Store the promise for Promise.all() to consume (rejection still propagates)
		this[kPromises].push(trackedPromise);
	}

	getPromises(): Array<Promise<any>> {
		return [...this[kPromises]];
	}

	/** @internal Called after synchronous dispatch completes */
	[kEndDispatchPhase](): void {
		this[kDispatchPhase] = false;
	}

	/** @internal Check if extensions are still allowed */
	[kCanExtend](): boolean {
		return this[kDispatchPhase] || this[kPendingCount] > 0;
	}
}

/**
 * Options for ShovelFetchEvent constructor (non-standard Shovel extension)
 */
export interface ShovelFetchEventInit extends EventInit {
	/**
	 * Platform-provided callback for extending request lifetime.
	 * Called automatically when waitUntil() is invoked.
	 * (e.g., Cloudflare's ctx.waitUntil)
	 */
	platformWaitUntil?: (promise: Promise<unknown>) => void;

	/**
	 * Platform-provided relay for a potential WebSocket upgrade. If
	 * `upgradeWebSocket()` is called during dispatch, the created connection
	 * is bound to this relay so `send()` / `close()` reach the real socket.
	 */
	wsRelay?: WebSocketRelay;
}

/**
 * Whether a request asks for a WebSocket upgrade: a GET whose `Upgrade`
 * header lists `websocket` (comma-separated tokens, any case). Shared by
 * `upgradeWebSocket()` and the platform adapters so they agree on which
 * requests can upgrade.
 */
export function isWebSocketUpgradeRequest(request: Request): boolean {
	if (request.method !== "GET") return false;
	const header = request.headers.get("upgrade");
	if (!header) return false;
	return header
		.split(",")
		.some((token) => token.trim().toLowerCase() === "websocket");
}

const kResponsePromise = Symbol("responsePromise");
const kResponded = Symbol("responded");
const kPlatformWaitUntil = Symbol("platformWaitUntil");
const kWsRelay = Symbol("wsRelay");
const kUpgradeResult = Symbol("upgradeResult");

/**
 * Whether an upgrade request may proceed given its `Origin` header. Browsers
 * always send one on a WebSocket handshake, and don't apply CORS to it, so
 * this is what stops another site from opening a socket with a visitor's
 * cookies. A request without the header isn't from a browser, and is allowed.
 */
function isUpgradeOriginAllowed(
	request: Request,
	allowed: string | string[] | undefined,
): boolean {
	const origin = request.headers.get("origin");
	if (origin === null || allowed === "*") return true;
	// Exact strings rather than parsed URLs: URL.origin is "null" for every
	// scheme like capacitor:// or chrome-extension://, so parsing would make
	// them all equal.
	if (
		typeof allowed === "string" ? allowed === origin : allowed?.includes(origin)
	) {
		return true;
	}

	const url = new URL(request.url);
	if (url.origin === origin) return true;
	// Behind a proxy that terminates TLS the server sees http: while the page
	// is on https:. Only that direction: an http: page is never same-origin
	// with a request known to be https:.
	return url.protocol === "http:" && origin === `https://${url.host}`;
}

export interface ShovelFetchEvent {
	[kResponsePromise]: Promise<Response> | null;
	[kResponded]: boolean;
	[kPlatformWaitUntil]?: (promise: Promise<unknown>) => void;
	[kWsRelay]?: WebSocketRelay;
	[kUpgradeResult]: ShovelWebSocketConnection | null;
}

/**
 * Shovel's FetchEvent implementation.
 *
 * Platforms can subclass this to add platform-specific properties (e.g., env bindings).
 * The platformWaitUntil hook allows platforms to extend request lifetime properly.
 */
export class ShovelFetchEvent
	extends ShovelExtendableEvent
	implements FetchEvent {
	readonly request: Request;
	readonly cookieStore: RequestCookieStore;
	readonly clientId: string;
	readonly handled: Promise<undefined>;
	readonly preloadResponse: Promise<any>;
	readonly resultingClientId: string;

	constructor(request: Request, options?: ShovelFetchEventInit) {
		super("fetch", options);
		this.request = request;
		this.cookieStore = new RequestCookieStore(request);
		this.clientId = "";
		this.handled = Promise.resolve(undefined);
		this.preloadResponse = Promise.resolve(undefined);
		this.resultingClientId = "";
		this[kResponsePromise] = null;
		this[kResponded] = false;
		this[kPlatformWaitUntil] = options?.platformWaitUntil;
		this[kWsRelay] = options?.wsRelay;
		this[kUpgradeResult] = null;
	}

	/** The URL of the request (convenience property) */
	get url(): string {
		return this.request.url;
	}

	override waitUntil(promise: Promise<any>): void {
		// Call platform hook first (e.g., Cloudflare ctx.waitUntil)
		if (this[kPlatformWaitUntil]) {
			this[kPlatformWaitUntil](promise);
		}
		// Then call parent implementation for internal tracking
		super.waitUntil(promise);
	}

	respondWith(response: Response | Promise<Response>): void {
		if (this[kResponded]) {
			throw new Error("respondWith() already called");
		}

		// Per spec, respondWith must be called during dispatch phase
		if (!this[kCanExtend]()) {
			throw new DOMException(
				"respondWith() must be called synchronously during event dispatch",
				"InvalidStateError",
			);
		}

		this[kResponded] = true;
		this[kResponsePromise] = Promise.resolve(response);

		// Per spec, respondWith() extends the event lifetime (allows async waitUntil)
		// We use waitUntil internally to track pending promise count
		this.waitUntil(this[kResponsePromise]);
	}

	getResponse(): Promise<Response> | null {
		return this[kResponsePromise];
	}

	hasResponded(): boolean {
		return this[kResponded];
	}

	upgradeWebSocket(
		init?:
			WebSocketUpgradeInit |
			Response |
			Promise<WebSocketUpgradeInit | Response | undefined>,
	): void {
		if (this[kResponded]) {
			throw new Error(
				"Cannot upgradeWebSocket() after respondWith() or a previous upgradeWebSocket()",
			);
		}
		// Like respondWith(), the claim is synchronous and the decision can be
		// async: the platform has to know before dispatch ends that no HTTP
		// response is coming from respondWith().
		if (!this[kCanExtend]()) {
			throw new DOMException(
				"upgradeWebSocket() must be called synchronously during event dispatch",
				"InvalidStateError",
			);
		}
		if (!isWebSocketUpgradeRequest(this.request)) {
			// Not a WebSocket handshake (a plain GET to a socket route, say).
			// Answer it the way HTTP says to, instead of throwing and leaving
			// the handler with no response.
			this.respondWith(
				new Response("Upgrade Required", {
					status: 426,
					headers: {Upgrade: "websocket", Connection: "Upgrade"},
				}),
			);
			return;
		}
		if (!this[kWsRelay]) {
			throw new Error(
				"upgradeWebSocket() requires a platform wsRelay (configure the adapter)",
			);
		}
		this[kResponded] = true;
		const relay = this[kWsRelay];
		// Resolves to the Response that rejects the upgrade, or null when the
		// upgrade is accepted. kHandleRequest returns either to the adapter.
		this[kResponsePromise] = Promise.resolve(init).then((value) => {
			if (value instanceof Response) {
				return value;
			}
			if (
				value !== undefined && (value === null || typeof value !== "object")
			) {
				throw new TypeError(
					"upgradeWebSocket() accepts undefined, {data, origin}, or a Response " +
						`(or a promise of one), not ${value === null ? "null" : typeof value}`,
				);
			}
			if (!isUpgradeOriginAllowed(this.request, value?.origin)) {
				getLogger(["shovel", "platform"]).warn(
					"Rejected a cross-origin WebSocket upgrade from {origin} to {url}. " +
						"To allow it, list it in the `origin` option of upgradeWebSocket().",
					{origin: this.request.headers.get("origin"), url: this.request.url},
				);
				return new Response("Cross-origin WebSocket upgrade not allowed", {
					status: 403,
				});
			}
			const connection = new ShovelWebSocketConnection({
				id: crypto.randomUUID(),
				url: this.request.url,
				relay,
				// A copy, and a check that it can be stored and moved: it has to
				// survive hibernation on Cloudflare
				data: structuredClone(value?.data),
			});
			this[kUpgradeResult] = connection;
			return null;
		}) as Promise<Response>;
		this.waitUntil(this[kResponsePromise]);
	}

	/** @internal Platforms read this to complete the physical handshake. */
	[kGetUpgradeResult](): ShovelWebSocketConnection | null {
		return this[kUpgradeResult];
	}
}

/**
 * Shovel's InstallEvent implementation
 */
export class ShovelInstallEvent extends ShovelExtendableEvent {
	constructor(eventInitDict?: EventInit) {
		super("install", eventInitDict);
	}
}

/**
 * Shovel's ActivateEvent implementation
 */
export class ShovelActivateEvent extends ShovelExtendableEvent {
	constructor(eventInitDict?: EventInit) {
		super("activate", eventInitDict);
	}
}
// ============================================================================
// ServiceWorker API Implementation
// ============================================================================

/**
 * ShovelClient - Internal implementation of Client for Shovel runtime
 * Note: Standard Client has no constructor - instances are created internally
 */
export class ShovelClient implements Client {
	readonly frameType: "auxiliary" | "top-level" | "nested" | "none";
	readonly id: string;
	readonly type: "window" | "worker" | "sharedworker";
	readonly url: string;

	constructor(
		options: {
			id: string;
			url: string;
			type?: "window" | "worker" | "sharedworker";
		},
	) {
		this.frameType = "none";
		this.id = options.id;
		this.url = options.url;
		this.type = options.type || "worker";
	}

	// postMessage overload with Transferable array
	postMessage(message: any, transfer: Transferable[]): void;
	// postMessage overload with StructuredSerializeOptions
	postMessage(message: any, options?: StructuredSerializeOptions): void;
	// Implementation
	postMessage(
		_message: any,
		_transferOrOptions?: Transferable[] | StructuredSerializeOptions,
	): void {
		(self as any).loggers
			.open("platform")
			.warn("Client.postMessage() not supported in server context");
	}
}

/**
 * ShovelWindowClient - Internal implementation of WindowClient for Shovel runtime
 * Note: Standard WindowClient has no constructor - instances are created internally
 */
export class ShovelWindowClient extends ShovelClient implements WindowClient {
	readonly focused: boolean;
	readonly visibilityState: DocumentVisibilityState;

	constructor(
		options: {
			id: string;
			url: string;
			focused?: boolean;
			visibilityState?: DocumentVisibilityState;
		},
	) {
		super({...options, type: "window"});
		this.focused = options.focused || false;
		this.visibilityState = options.visibilityState || "hidden";
	}

	async focus(): Promise<WindowClient> {
		(self as any).loggers
			.open("platform")
			.warn("WindowClient.focus() not supported in server context");
		return this;
	}

	async navigate(_url: string): Promise<WindowClient | null> {
		(self as any).loggers
			.open("platform")
			.warn("WindowClient.navigate() not supported in server context");
		return null;
	}
}

/**
 * ShovelClients - Internal implementation of Clients for Shovel runtime
 * Note: Standard Clients has no constructor - instances are created internally
 */
export class ShovelClients implements Clients {
	async claim(): Promise<void> {
		// No-op: HTTP servers don't have persistent clients to claim
	}

	async get(_id: string): Promise<Client | undefined> {
		return undefined;
	}

	async matchAll<T extends ClientQueryOptions>(
		_options?: T,
	): Promise<ReadonlyArray<T["type"] extends "window"
		? WindowClient
		: Client>> {
		return [] as ReadonlyArray<T["type"] extends "window"
			? WindowClient
			: Client>;
	}

	async openWindow(_url: string): Promise<WindowClient | null> {
		(self as any).loggers
			.open("platform")
			.warn("Clients.openWindow() not supported in server context");
		return null;
	}
}

/**
 * ExtendableMessageEvent represents message events with waitUntil support
 */
export interface ExtendableMessageEventInit extends EventInit {
	data?: any;
	origin?: string;
	lastEventId?: string;
	source?: Client | ServiceWorker | MessagePort | null;
	ports?: MessagePort[];
}

export class ExtendableMessageEvent extends ShovelExtendableEvent {
	readonly data: any;
	readonly origin: string;
	readonly lastEventId: string;
	readonly source: Client | ServiceWorker | MessagePort | null;
	readonly ports: readonly MessagePort[];

	constructor(type: string, eventInitDict?: ExtendableMessageEventInit) {
		super(type, eventInitDict);
		this.data = eventInitDict?.data ?? null;
		this.origin = eventInitDict?.origin ?? "";
		this.lastEventId = eventInitDict?.lastEventId ?? "";
		this.source = eventInitDict?.source ?? null;
		this.ports = Object.freeze([...(eventInitDict?.ports ?? [])]);
	}
}

// ─── WebSocket ──────────────────────────────────────────────────────────────
// Functional events for server-side WebSocket handling in ServiceWorker.
//
// Design:
// - FetchEvent.upgradeWebSocket(init | promise) accepts or rejects, like
//   respondWith(); an accepted upgrade creates a WebSocketConnection (below)
//   carrying a structured clone of init.data
// - websocketopen / websocketmessage / websocketclose fire at
//   ServiceWorkerGlobalScope, each with the connection as `source`. User code
//   first gets the connection in websocketopen, once the socket is live.
// - Connection.subscribe(channel) routes BC messages on that channel to send()
//
// Constraints:
// - Per-connection dispatch is serialized (ordered queues) so handlers can
//   never observe out-of-order messages.
// - Removal from registries is deferred until AFTER websocketclose dispatches,
//   so handlers can still find the connection via event.source.
// - Subscriptions are persistable data (Set<string>); BC listener closures
//   are ephemeral and re-registered on each isolate wake.

/** RFC 6455: a close frame's reason fits in 123 bytes (125 minus the code). */
const MAX_CLOSE_REASON_BYTES = 123;

const kRelay = Symbol("relay");
const kSubscribedChannels = Symbol("subscribedChannels");
const kSubscriptions = Symbol("subscriptions");
const kClosed = Symbol("closed");
const kOnStateChange = Symbol("onStateChange");

export interface ShovelWebSocketConnection {
	[kRelay]: WebSocketRelay;
	[kSubscribedChannels]: Set<string>;
	[kSubscriptions]: Map<string, ShovelBroadcastChannel>;
	[kClosed]: boolean;
	[kOnStateChange]?: () => void;
}

/**
 * Runtime connection handle implementing the WebSocketConnection interface
 * from globals.d.ts. Instances are created when FetchEvent.upgradeWebSocket() accepts
 * or by platform adapters rehydrating from stored state after hibernation.
 *
 * Subscriptions are realized as BroadcastChannel listeners internal to the
 * connection — when the subscribed channel sees a string/ArrayBuffer message
 * (locally or via the backend), it forwards to `send()`. The BC instances are
 * ephemeral closure state; the *set of subscribed channel names* is the
 * persistable state recovered after hibernation, and the BC instances are
 * rebuilt from that set on each wake.
 */
export class ShovelWebSocketConnection implements WebSocketConnection {
	readonly id: string;
	readonly url: string;
	readonly data: unknown;

	constructor(
		options: {
			id: string;
			url: string;
			relay: WebSocketRelay;
			data?: unknown;
			subscribedChannels?: Iterable<string>;

			/**
			 * Called after `subscribe()` or `unsubscribe()` changes the persistable
			 * state, wherever the call came from (this connection's own handler,
			 * another connection's, a timer). Adapters that persist the state
			 * (Cloudflare's hibernation attachment) use it to save the change.
			 */
			onStateChange?: () => void;
		},
	) {
		this.id = options.id;
		this.url = options.url;
		this.data = options.data;
		this[kRelay] = options.relay;
		this[kSubscribedChannels] = new Set(options.subscribedChannels ?? []);
		this[kSubscriptions] = new Map();
		this[kClosed] = false;
		this[kOnStateChange] = options.onStateChange;
		// On a fresh upgrade, there are no subscribed channels.
		// On hibernation rehydration, we re-register BC listeners for each
		// previously-subscribed channel so forwarding resumes.
		for (const channel of this[kSubscribedChannels]) {
			openSubscription(this, channel);
		}
	}

	send(data: string | ArrayBuffer): void {
		if (this[kClosed]) return;
		this[kRelay].send(this.id, data);
	}

	/**
	 * Close the connection. Arguments are checked the way WebSocket.close()
	 * checks them, so a bad call throws here instead of inside the socket
	 * library (or, in pool mode, in the supervisor process):
	 * - `code` must be one an endpoint may send: 1000-1003, 1007-1014 or
	 *   3000-4999. (WHATWG's client-side close() allows only 1000 and
	 *   3000-4999; a server also needs codes such as 1001, 1008 and 1011.)
	 *   Otherwise this throws an "InvalidAccessError" DOMException.
	 * - `reason` must be at most 123 bytes of UTF-8, or this throws a
	 *   "SyntaxError" DOMException.
	 * The connection only counts as closed once the close has been handed to
	 * the socket.
	 */
	close(code?: number, reason?: string): void {
		if (this[kClosed]) return;
		if (code !== undefined && !isSendableCloseCode(code)) {
			throw new DOMException(
				`Invalid WebSocket close code ${code}: use 1000-1003, 1007-1014 or 3000-4999`,
				"InvalidAccessError",
			);
		}
		if (
			reason !== undefined &&
			new TextEncoder().encode(reason).byteLength > MAX_CLOSE_REASON_BYTES
		) {
			throw new DOMException(
				`WebSocket close reason is longer than ${MAX_CLOSE_REASON_BYTES} bytes of UTF-8`,
				"SyntaxError",
			);
		}
		this[kRelay].close(this.id, code, reason);
		this[kClosed] = true;
	}

	subscribe(channel: string): void {
		if (this[kClosed]) return;
		if (this[kSubscribedChannels].has(channel)) return;
		this[kSubscribedChannels].add(channel);
		openSubscription(this, channel);
		this[kOnStateChange]?.();
	}

	unsubscribe(channel: string): void {
		if (!this[kSubscribedChannels].delete(channel)) return;
		const bc = this[kSubscriptions].get(channel);
		if (bc) {
			this[kSubscriptions].delete(channel);
			try {
				bc.close();
			} catch (_err) {
				// Best-effort unsubscribe; never propagate backend errors.
			}
		}
		if (!this[kClosed]) this[kOnStateChange]?.();
	}

	/**
	 * @internal Mark the connection closed without releasing subscriptions.
	 * Set before `websocketclose` handlers run: a handler that publishes to a
	 * channel this connection subscribes to must not echo into the
	 * already-closed socket (Node surfaces it as a socket error, workerd
	 * throws in the BC dispatch microtask), while other connections'
	 * subscriptions still deliver.
	 */
	_markClosed(): void {
		this[kClosed] = true;
	}

	/** @internal Whether the connection is closed or closing. */
	_isClosed(): boolean {
		return this[kClosed];
	}

	/**
	 * @internal Called during teardown to retire the connection: marks it
	 * closed (so any retained reference's `send` / `close` / `subscribe`
	 * calls become no-ops) AND releases all BroadcastChannel subscriptions.
	 *
	 * Used by:
	 *  - `dispatchWebSocketClose` after handlers run
	 *  - platform adapters cleaning up after a failed handshake
	 *  - the runtime when the worker drops a phantom upgrade
	 */
	_releaseSubscriptions(): void {
		this[kClosed] = true;
		for (const [, bc] of this[kSubscriptions]) {
			try {
				bc.close();
			} catch (_err) {
				/* best-effort */
			}
		}
		this[kSubscriptions].clear();
		this[kSubscribedChannels].clear();
	}

	/** @internal Serialize persistable state for hibernation storage. */
	[kGetConnectionState](): WebSocketConnectionState {
		return {
			id: this.id,
			url: this.url,
			data: this.data,
			subscribedChannels: [...this[kSubscribedChannels]],
		};
	}

	/** @internal Rebind the relay (used by platform adapters after wake-up). */
	[kBindRelay](relay: WebSocketRelay): void {
		this[kRelay] = relay;
	}
}

function openSubscription(
	connection: ShovelWebSocketConnection,
	channel: string,
): void {
	const bc = new ShovelBroadcastChannel(channel);
	// Use addEventListener rather than `bc.onmessage = …`. workerd treats
	// assigning the on-attribute as also registering a listener; combined
	// with the BC delivery path that calls both `dispatchEvent` and
	// `onmessage?.call`, a property-style handler fires twice per publish.
	bc.addEventListener("message", (event: Event) => {
		if (connection[kClosed]) return;
		const frame = toFrame((event as MessageEvent).data);
		if (frame !== undefined) {
			connection.send(frame);
		}
	});
	connection[kSubscriptions].set(channel, bc);
}

export interface ShovelWebSocketMessageEvent {
	[kPlatformWaitUntil]?: (promise: Promise<unknown>) => void;
}

/**
 * Dispatched when a message arrives on an accepted WebSocket connection.
 * `source` is the connection that sent the message.
 */
export class ShovelWebSocketMessageEvent
	extends ShovelExtendableEvent
	implements WebSocketMessageEvent {
	readonly source: ShovelWebSocketConnection;
	readonly data: string | ArrayBuffer;

	constructor(
		source: ShovelWebSocketConnection,
		data: string | ArrayBuffer,
		platformWaitUntil?: (promise: Promise<unknown>) => void,
	) {
		super("websocketmessage");
		this.source = source;
		this.data = data;
		this[kPlatformWaitUntil] = platformWaitUntil;
	}

	override waitUntil(promise: Promise<any>): void {
		// Hand background work to the platform (e.g. Cloudflare ctx.waitUntil) so
		// it survives past dispatch without the per-connection frame loop having
		// to await it. Mirrors ShovelFetchEvent.
		if (this[kPlatformWaitUntil]) {
			this[kPlatformWaitUntil](promise);
		}
		super.waitUntil(promise);
	}
}

export interface ShovelWebSocketOpenEvent {
	[kPlatformWaitUntil]?: (promise: Promise<unknown>) => void;
}

/**
 * Dispatched once an accepted WebSocket connection is open, before any of
 * its messages. `source` is the new connection.
 */
export class ShovelWebSocketOpenEvent
	extends ShovelExtendableEvent
	implements WebSocketOpenEvent {
	readonly source: ShovelWebSocketConnection;

	constructor(
		source: ShovelWebSocketConnection,
		platformWaitUntil?: (promise: Promise<unknown>) => void,
	) {
		super("websocketopen");
		this.source = source;
		this[kPlatformWaitUntil] = platformWaitUntil;
	}

	override waitUntil(promise: Promise<any>): void {
		if (this[kPlatformWaitUntil]) {
			this[kPlatformWaitUntil](promise);
		}
		super.waitUntil(promise);
	}
}

/**
 * Dispatched when an accepted WebSocket connection closes. `source` is the
 * closed connection: sending on it does nothing.
 */
export class ShovelWebSocketCloseEvent
	extends ShovelExtendableEvent
	implements WebSocketCloseEvent {
	readonly source: ShovelWebSocketConnection;
	readonly code: number;
	readonly reason: string;
	readonly wasClean: boolean;

	constructor(
		source: ShovelWebSocketConnection,
		code: number,
		reason: string,
		wasClean: boolean,
	) {
		super("websocketclose");
		this.source = source;
		this.code = code;
		this.reason = reason;
		this.wasClean = wasClean;
	}
}

/**
 * Close codes an endpoint may put in a close frame: RFC 6455's defined codes
 * minus the reserved ones (1004, 1005, 1006 and 1015), plus the registered
 * (3000-3999) and private (4000-4999) ranges. This is also the set `ws` and
 * workerd accept, so a code that passes never throws in the socket library.
 */
function isSendableCloseCode(code: number): boolean {
	if (!Number.isInteger(code)) return false;
	if (code >= 3000 && code <= 4999) return true;
	return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014);
}

/**
 * The frame a BroadcastChannel message becomes on a subscribed socket.
 * Strings and binary data are sent as they are; anything else is sent as
 * JSON text, since postMessage() callers normally pass objects.
 */
function toFrame(data: unknown): string | ArrayBuffer | undefined {
	if (typeof data === "string" || data instanceof ArrayBuffer) {
		return data;
	}
	if (ArrayBuffer.isView(data)) {
		return toArrayBuffer(
			new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
		);
	}
	try {
		return JSON.stringify(data);
	} catch (error) {
		getLogger(["shovel", "platform"]).error(
			"Could not send a BroadcastChannel message as JSON: {error}",
			{error},
		);
		return undefined;
	}
}

// ─── End WebSocket ──────────────────────────────────────────────────────────

/**
 * ShovelServiceWorker - Internal implementation of ServiceWorker for Shovel runtime
 * Note: Standard ServiceWorker has no constructor - instances are created internally
 */
export class ShovelServiceWorker extends EventTarget implements ServiceWorker {
	scriptURL: string;
	state:
		"parsed" |
		"installing" |
		"installed" |
		"activating" |
		"activated" |
		"redundant";

	// Event handlers required by Web API
	onstatechange: ((ev: Event) => any) | null;
	onerror: ((ev: Event) => any) | null;

	constructor(
		scriptURL: string,

		state:
			"parsed" |
			"installing" |
			"installed" |
			"activating" |
			"activated" |
			"redundant" = "parsed",
	) {
		super();
		this.scriptURL = scriptURL;
		this.state = state;
		this.onstatechange = null;
		this.onerror = null;
	}

	// postMessage overload with Transferable array
	postMessage(message: any, transfer: Transferable[]): void;
	// postMessage overload with StructuredSerializeOptions
	postMessage(message: any, options?: StructuredSerializeOptions): void;
	// Implementation
	postMessage(
		_message: any,
		_transferOrOptions?: Transferable[] | StructuredSerializeOptions,
	): void {
		(self as any).loggers
			.open("platform")
			.warn("ServiceWorker.postMessage() not implemented in server context");
	}

	// Events: statechange, error
}

function setState(
	serviceWorker: ShovelServiceWorker,
	state: ShovelServiceWorker["state"],
): void {
	if (serviceWorker.state !== state) {
		serviceWorker.state = state;
		serviceWorker.dispatchEvent(new Event("statechange"));
	}
}

/**
 * ShovelNavigationPreloadManager - Internal implementation of NavigationPreloadManager
 * Note: Standard NavigationPreloadManager has no constructor - instances are created internally
 */
export class ShovelNavigationPreloadManager
	implements NavigationPreloadManager {
	async disable(): Promise<void> {
		// No-op in server context
	}

	async enable(): Promise<void> {
		// No-op in server context
	}

	async getState(): Promise<{enabled: boolean; headerValue: string}> {
		return {enabled: false, headerValue: ""};
	}

	async setHeaderValue(_value: string): Promise<void> {
		// No-op in server context
	}
}

const kServiceWorker = Symbol("serviceWorker");

/** @internal Symbol for handling fetch requests */
const kHandleRequest = Symbol("handleRequest");

const kWrappedListeners = Symbol("wrappedListeners");

export interface ShovelServiceWorkerRegistration {
	[kServiceWorker]: ShovelServiceWorker;

	/** original listener -> wrapped listener, per event type (for removal). */
	[kWrappedListeners]: Map<string, WeakMap<object, EventListener>>;
}

/**
 * ShovelServiceWorkerRegistration - Internal implementation of ServiceWorkerRegistration
 * This is also the Shovel ServiceWorker runtime - they are unified into one class
 * Note: Standard ServiceWorkerRegistration has no constructor - instances are created internally
 */
export class ShovelServiceWorkerRegistration
	extends EventTarget
	implements ServiceWorkerRegistration {
	readonly scope: string;
	readonly updateViaCache: "imports" | "all" | "none";
	readonly navigationPreload: NavigationPreloadManager;

	// Web API properties (not supported in server context, but required by interface)
	readonly cookies: any;
	readonly pushManager: any;
	onupdatefound: ((ev: Event) => any) | null;

	constructor(scope = "/", scriptURL = "/") {
		super();
		this[kWrappedListeners] = new Map();
		this.scope = scope;
		this.updateViaCache = "imports";
		this.navigationPreload = new ShovelNavigationPreloadManager();
		this[kServiceWorker] = new ShovelServiceWorker(scriptURL, "parsed");
		this.cookies = null;
		this.pushManager = null;
		this.onupdatefound = null;
	}

	// Standard ServiceWorkerRegistration properties
	get active(): ServiceWorker | null {
		return this[kServiceWorker].state === "activated"
			? this[kServiceWorker]
			: null;
	}

	get installing(): ServiceWorker | null {
		return this[kServiceWorker].state === "installing"
			? this[kServiceWorker]
			: null;
	}

	get waiting(): ServiceWorker | null {
		return this[kServiceWorker].state === "installed"
			? this[kServiceWorker]
			: null;
	}

	/**
	 * Check if ready to handle requests (Shovel extension)
	 */
	get ready(): boolean {
		return this[kServiceWorker].state === "activated";
	}

	/**
	 * A listener that throws must not take the server down with it: Node and
	 * Bun report it as an uncaught exception, which ends the worker, so one
	 * request or frame a handler doesn't expect would be enough. Errors from
	 * websocket and fetch listeners are caught here instead. A fetch event
	 * that nothing answered then fails with the listener's error.
	 *
	 * WebSocket events auto-extend with promises returned by async listeners:
	 * `async (event) => {...}` has no respondWith() to absorb a rejection, so
	 * without this an async handler's throw becomes an unhandled rejection
	 * that can kill the worker thread — and any subscribe() after an await
	 * would be invisible to adapters that persist state when dispatch
	 * settles (Durable Object hibernation). The returned promise is fed to
	 * event.waitUntil() with rejections logged, mirroring how respondWith
	 * absorbs fetch handler rejections.
	 */
	override addEventListener(
		type: string,
		callback: EventListenerOrEventListenerObject | null,
		options?: AddEventListenerOptions | boolean,
	): void {
		const isWebSocketEvent = WEBSOCKET_EVENTS.has(type);
		if ((isWebSocketEvent || type === "fetch") && callback !== null) {
			let byType = this[kWrappedListeners].get(type);
			if (!byType) {
				byType = new WeakMap();
				this[kWrappedListeners].set(type, byType);
			}
			let wrapped = byType.get(callback);
			if (!wrapped) {
				wrapped = (event: Event) => {
					let result: unknown;
					try {
						result = typeof callback === "function"
							? callback(event)
							: callback.handleEvent(event);
					} catch (error) {
						if (
							event instanceof ShovelFetchEvent &&
							!event.hasResponded() &&
							!fetchListenerErrors.has(event)
						) {
							// Logged when the request fails with it
							fetchListenerErrors.set(event, {error});
						} else {
							getLogger(["shovel", "platform"]).error(
								"{type} listener threw: {error}",
								{type, error},
							);
						}
						return;
					}
					const thenable = result as unknown as Promise<unknown> | undefined;
					if (thenable && typeof thenable.then === "function") {
						const absorbed = thenable.then(undefined, (err: unknown) => {
							getLogger(["shovel", "platform"]).error(
								"Async {type} listener rejected: {error}",
								{type, error: err},
							);
						});
						const maybeExtendable = event as Event &
							{waitUntil?: (p: Promise<unknown>) => void};
						if (
							isWebSocketEvent &&
							typeof maybeExtendable.waitUntil === "function"
						) {
							maybeExtendable.waitUntil(absorbed);
						}
					}
				};
				byType.set(callback, wrapped);
			}
			super.addEventListener(type, wrapped, options);
			return;
		}
		super.addEventListener(type, callback, options);
	}

	override removeEventListener(
		type: string,
		callback: EventListenerOrEventListenerObject | null,
		options?: EventListenerOptions | boolean,
	): void {
		if ((WEBSOCKET_EVENTS.has(type) || type === "fetch") && callback !== null) {
			const wrapped = this[kWrappedListeners].get(type)?.get(callback);
			if (wrapped) {
				super.removeEventListener(type, wrapped, options);
				return;
			}
		}
		super.removeEventListener(type, callback, options);
	}

	// Standard ServiceWorkerRegistration methods
	async getNotifications(
		_options?: NotificationOptions,
	): Promise<Notification[]> {
		return [];
	}

	async showNotification(
		_title: string,
		_options?: NotificationOptions,
	): Promise<void> {
		(self as any).loggers
			.open("platform")
			.warn("Notifications not supported in server context");
	}

	async sync(): Promise<void> {
		// No-op in server context
	}

	async unregister(): Promise<boolean> {
		return false;
	}

	async update(): Promise<ServiceWorkerRegistration> {
		// No-op in server context - just return this registration
		return this;
	}

	/**
	 * Handle a fetch request
	 * @internal Use the kHandleRequest symbol to access this method
	 *
	 * Platforms create a ShovelFetchEvent (or subclass) with platform-specific
	 * properties and hooks, then pass it to this method for dispatching.
	 *
	 * @param event - The fetch event to handle (created by platform adapter)
	 */
	// Returns null when the handler upgraded the connection (no HTTP
	// response exists); upgrade-aware callers check, dispatchRequest throws.
	async [kHandleRequest](event: ShovelFetchEvent): Promise<Response | null> {
		// Allow fetch during any lifecycle state after parsing (installing, installed,
		// activating, activated). This enables fetch() during install/activate handlers
		// for use cases like SSG cache warming. Fetch handlers are registered during
		// module evaluation, before lifecycle events dispatch.
		if (this[kServiceWorker].state === "parsed") {
			throw new Error("ServiceWorker not initialized");
		}

		// Run the request handling within the AsyncLocalStorage context
		// This makes event.cookieStore available via self.cookieStore
		return cookieStoreStorage.run(event.cookieStore, async () => {
			// Dispatch event using native EventTarget
			this.dispatchEvent(event);

			// End the dispatch phase - after this, waitUntil/respondWith require pending promises
			event[kEndDispatchPhase]();

			// Per ServiceWorker spec, respondWith() must be called synchronously
			// during event dispatch. No need to defer - check immediately.
			if (!event.hasResponded()) {
				const thrown = fetchListenerErrors.get(event);
				if (thrown) throw thrown.error;
				throw new Error(
					"No response provided for fetch event. " +
						"respondWith() must be called synchronously during event dispatch.",
				);
			}

			// Get the response (may be a Promise). Null when the handler
			// called upgradeWebSocket() instead of respondWith() — the
			// platform adapter assembles the 101 itself and reads
			// `event.cookieStore.getSetCookieHeaders()` directly to decorate
			// the handshake.
			const response = await event.getResponse();

			// Note: waitUntil promises are already handled via platformWaitUntil hook
			// in the event constructor, so no additional handling needed here.

			// Apply cookie changes from the cookieStore to the response.
			if (response && event.cookieStore.hasChanges()) {
				const setCookieHeaders = event.cookieStore.getSetCookieHeaders();
				const headers = new Headers(response.headers);

				// Add all Set-Cookie headers
				for (const setCookie of setCookieHeaders) {
					headers.append("Set-Cookie", setCookie);
				}

				// Create new response with updated headers
				return new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers,
				});
			}

			return response;
		});
	}

	// Events: updatefound (standard), plus Shovel lifecycle events
}

/**
 * Dispatch the install lifecycle event
 * @internal Use runLifecycle() instead of calling registration directly
 */
async function dispatchInstall(
	registration: ShovelServiceWorkerRegistration,
): Promise<void> {
	if (registration[kServiceWorker].state !== "parsed") return;

	setState(registration[kServiceWorker], "installing");

	return new Promise<void>((resolve, reject) => {
		const event = new ShovelInstallEvent();

		// Dispatch event asynchronously to allow listener errors to be deferred
		queueMicrotask(() => {
			try {
				registration.dispatchEvent(event);
			} catch (error) {
				// Allow errors in event listeners to propagate as uncaught exceptions
				queueMicrotask(() => {
					throw error;
				});
			}

			const promises = event.getPromises();
			if (promises.length === 0) {
				setState(registration[kServiceWorker], "installed");
				resolve();
			} else {
				// Use Promise.all() so waitUntil rejections fail the install
				// Wrap with timeout to prevent indefinite hangs
				promiseWithTimeout(
					Promise.all(promises),
					30000,
					"ServiceWorker install event timed out after 30s - waitUntil promises did not resolve",
				)
					.then(() => {
						setState(registration[kServiceWorker], "installed");
						resolve();
					})
					.catch(reject);
			}
		});
	});
}

/**
 * Dispatch the activate lifecycle event
 * @internal Use runLifecycle() instead of calling registration directly
 */
async function dispatchActivate(
	registration: ShovelServiceWorkerRegistration,
): Promise<void> {
	if (registration[kServiceWorker].state !== "installed") {
		throw new Error("ServiceWorker must be installed before activation");
	}

	setState(registration[kServiceWorker], "activating");

	return new Promise<void>((resolve, reject) => {
		const event = new ShovelActivateEvent();

		// Dispatch event asynchronously to allow listener errors to be deferred
		queueMicrotask(() => {
			try {
				registration.dispatchEvent(event);
			} catch (error) {
				// Allow errors in event listeners to propagate as uncaught exceptions
				queueMicrotask(() => {
					throw error;
				});
			}

			const promises = event.getPromises();
			if (promises.length === 0) {
				setState(registration[kServiceWorker], "activated");
				resolve();
			} else {
				// Use Promise.all() so waitUntil rejections fail the activation
				// Wrap with timeout to prevent indefinite hangs
				promiseWithTimeout(
					Promise.all(promises),
					30000,
					"ServiceWorker activate event timed out after 30s - waitUntil promises did not resolve",
				)
					.then(() => {
						setState(registration[kServiceWorker], "activated");
						resolve();
					})
					.catch(reject);
			}
		});
	});
}

/**
 * Run ServiceWorker lifecycle events on a registration.
 *
 * This is the proper way to trigger lifecycle events in Shovel's server-side runtime.
 * Unlike browsers where lifecycle is automatic, server-side code must explicitly
 * trigger these events after registering event handlers.
 *
 * @param registration - The ServiceWorkerRegistration to run lifecycle on
 * @param stage - Which lifecycle stage to run:
 *   - "install": Run only the install event
 *   - "activate": Run install then activate (default)
 *
 * @example
 * ```typescript
 * const {registration} = await initWorkerRuntime({config});
 * await import("./server.js"); // Register event handlers
 * await runLifecycle(registration); // Runs install + activate
 * ```
 */
export async function runLifecycle(
	registration: ShovelServiceWorkerRegistration,
	stage: "install" | "activate" = "activate",
): Promise<void> {
	await dispatchInstall(registration);
	if (stage === "activate") {
		await dispatchActivate(registration);
	}
}

/**
 * Create a registration whose ServiceWorker is already activated.
 *
 * For supervisors that run the lifecycle inside worker threads and only
 * need a registration that reflects the finished state.
 */
export function createActivatedRegistration(
	scope: string,
	scriptURL: string,
): ShovelServiceWorkerRegistration {
	const registration = new ShovelServiceWorkerRegistration(scope, scriptURL);
	setState(registration[kServiceWorker], "activated");
	return registration;
}

/**
 * Dispatch a fetch request to a ServiceWorker registration.
 *
 * This is the proper way to dispatch requests in Shovel's server-side runtime.
 * Platforms should use this function rather than accessing internal methods directly.
 *
 * @param registration - The ServiceWorkerRegistration to dispatch to
 * @param requestOrEvent - The Request to dispatch, or a pre-constructed ShovelFetchEvent
 * @returns The Response from the ServiceWorker
 *
 * @example
 * ```typescript
 * // Simple usage with a Request
 * const response = await dispatchRequest(registration, request);
 *
 * // Platform-specific usage with a custom FetchEvent subclass
 * const event = new CloudflareFetchEvent(request, {env, platformWaitUntil});
 * const response = await dispatchRequest(registration, event);
 * ```
 */
export async function dispatchRequest(
	registration: ShovelServiceWorkerRegistration,
	requestOrEvent: Request | ShovelFetchEvent,
): Promise<Response> {
	const event = requestOrEvent instanceof ShovelFetchEvent
		? requestOrEvent
		: new ShovelFetchEvent(requestOrEvent);
	const response = await registration[kHandleRequest](event);
	if (response === null) {
		// The handler upgraded the connection. Callers of dispatchRequest are
		// plain HTTP paths with no socket to hand over — surfacing a typed
		// error here beats every caller holding a silently-null "Response".
		throw new Error(
			"Request upgraded to a WebSocket through a non-upgrade path; " +
				"use dispatchFetchEvent with a wsRelay for upgrade-capable paths",
		);
	}
	return response;
}

/**
 * Like `dispatchRequest` but returns both the event and the response (or null
 * if the handler upgraded to WebSocket instead of responding). Platforms use
 * this when they need to inspect `event[kGetUpgradeResult]()` after dispatch.
 */
/**
 * Copy a Node Buffer / typed-array view into a standalone ArrayBuffer.
 * Node's Buffer pooling shares one backing ArrayBuffer across many small
 * buffers — handing `view.buffer` to user code would leak unrelated bytes
 * and pin the pool slab. Every adapter converting inbound binary frames
 * must use this (previously three hand-rolled copies).
 */
export function toArrayBuffer(view: Uint8Array): ArrayBuffer {
	return view.buffer.slice(
		view.byteOffset,
		view.byteOffset + view.byteLength,
	) as ArrayBuffer;
}

/**
 * How much a connection may have waiting to be dispatched, in bytes. Frames
 * wait while `websocketopen` handlers finish, and a client that sends at full
 * speed meanwhile must not fill the server's memory.
 */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

/** Counted per frame on top of its data, so that empty frames add up too. */
const QUEUED_FRAME_OVERHEAD = 256;

/**
 * Tracks the bytes each connection has waiting. `add` returns false when the
 * frame doesn't fit; one frame always fits in an empty queue. Call `remove`
 * with the same frame once it has been dispatched.
 */
export function createQueueLimit(limit: number = MAX_QUEUED_BYTES): {
	add(id: string, data: string | ArrayBuffer): boolean;
	remove(id: string, data: string | ArrayBuffer): void;
	clear(id: string): void;
} {
	const queued = new Map<string, number>();
	const sizeOf = (data: string | ArrayBuffer) =>
		QUEUED_FRAME_OVERHEAD +
		(typeof data === "string" ? data.length : data.byteLength);
	return {
		add(id, data) {
			const current = queued.get(id) ?? 0;
			const next = current + sizeOf(data);
			if (current > 0 && next > limit) return false;
			queued.set(id, next);
			return true;
		},
		remove(id, data) {
			const next = (queued.get(id) ?? 0) - sizeOf(data);
			if (next > 0) queued.set(id, next);
			else queued.delete(id);
		},
		clear(id) {
			queued.delete(id);
		},
	};
}

/**
 * Close a connection whose client sends faster than its messages can be
 * handled. Closing it also drops the messages it has waiting.
 */
export function closeOverloaded(connection: ShovelWebSocketConnection): void {
	getLogger(["shovel", "platform"]).warn(
		"Closing WebSocket {id}: too many messages are waiting to be handled",
		{id: connection.id},
	);
	connection.close(1013, "Too many messages waiting");
}

/**
 * Per-connection ordered dispatch: open, then each frame, then the final
 * close, strictly in arrival order. Each task's returned promise is awaited
 * before the next runs: `dispatchWebSocketOpen`'s waits for the open
 * handlers' async work, while `dispatchWebSocketMessage`'s resolves right
 * after the synchronous part of the handlers, so message work that
 * continues after an await may interleave across frames by design.
 * Separate connections proceed independently. Errors are logged and never
 * break the chain. `release` drops the chain reference so long-lived pools
 * don't retain settled promise chains.
 *
 * `enqueueMessage` is `enqueue` for a frame: it drops the frame if the
 * connection is closed, and closes the connection if too much is waiting.
 */
export function createOrderedDispatch(): {
	enqueue(id: string, task: () => Promise<void>): void;
	enqueueMessage(
		registration: ShovelServiceWorkerRegistration,
		connection: ShovelWebSocketConnection,
		data: string | ArrayBuffer,
	): void;
	release(id: string): void;
	drain(): Promise<void>;
} {
	const chains = new Map<string, Promise<void>>();
	const queueLimit = createQueueLimit();
	const enqueue = (id: string, task: () => Promise<void>) => {
		const prev = chains.get(id) ?? Promise.resolve();
		const next = prev.then(task).catch((err) => {
			getLogger(["shovel", "platform"]).error(
				"WebSocket dispatch error: {error}",
				{error: err},
			);
		});
		chains.set(id, next);
	};
	return {
		enqueue,
		enqueueMessage(registration, connection, data) {
			if (connection._isClosed()) return;
			if (!queueLimit.add(connection.id, data)) {
				closeOverloaded(connection);
				return;
			}
			enqueue(connection.id, () => {
				queueLimit.remove(connection.id, data);
				return dispatchWebSocketMessage(registration, connection, data);
			});
		},
		release(id) {
			chains.delete(id);
			queueLimit.clear(id);
		},

		/** Settle every in-flight chain (shutdown/cleanup paths). */
		async drain() {
			await Promise.allSettled([...chains.values()]);
		},
	};
}

/**
 * Convert a thrown value from a fetch/upgrade handler into an HTTP response.
 *
 * Fails closed: an unset MODE must not leak stack traces (see the 0.2.21
 * security fix) — verbose error bodies require MODE === "development"
 * explicitly. One shared implementation so HTTP and WebSocket-upgrade paths
 * on every platform apply the same policy.
 */
export function errorToResponse(error: unknown): Response {
	const err = error instanceof Error ? error : new Error(String(error));
	const httpError = isHTTPError(error)
		? error
		: new InternalServerError(err.message, {cause: err});
	const errorLogger = getLogger(["shovel", "platform"]);
	if (httpError.status >= 500) {
		errorLogger.error("Handler error: {error}", {error: err});
	} else {
		errorLogger.warn("Handler error: {status} {error}", {
			status: httpError.status,
			error: err,
		});
	}
	const isDev = import.meta.env?.MODE === "development";
	return httpError.toResponse(isDev);
}

export async function dispatchFetchEvent(
	registration: ShovelServiceWorkerRegistration,
	requestOrEvent: Request | ShovelFetchEvent,
	init?: ShovelFetchEventInit,
): Promise<{event: ShovelFetchEvent; response: Response | null}> {
	const event = requestOrEvent instanceof ShovelFetchEvent
		? requestOrEvent
		: new ShovelFetchEvent(requestOrEvent, init);
	const response = await registration[kHandleRequest](event);
	return {event, response};
}

/**
 * In-flight extension promises (waitUntil, and promises returned by async
 * listeners) from `websocketopen` and `websocketmessage`. On Node/Bun there
 * is no `platformWaitUntil` (that's Cloudflare's ctx.waitUntil), so a handler
 * doing `await db.insert(...)` would otherwise be truncated when the worker
 * shuts down and closes databases. Shutdown drains this set before
 * `databases.closeAll()`.
 */
const pendingMessageWork = new Set<Promise<unknown>>();

/** How long shutdown waits for in-flight websocket handler work by default. */
const WEBSOCKET_DRAIN_TIMEOUT = 4000;

/**
 * @internal Wait for outstanding async websocket handler work, up to
 * `timeout` ms (the same budget Bun's server gives in-flight requests at
 * shutdown). A handler that never settles must not hold shutdown hostage.
 */
export async function drainWebSocketMessageWork(
	timeout: number = WEBSOCKET_DRAIN_TIMEOUT,
): Promise<void> {
	if (pendingMessageWork.size === 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeout);
	});
	const result = await Promise.race([
		Promise.allSettled([...pendingMessageWork]),
		timedOut,
	]);
	clearTimeout(timer);
	if (result === "timeout") {
		getLogger(["shovel", "platform"]).warn(
			"Gave up waiting for {count} websocket handler promises after {timeout}ms",
			{count: pendingMessageWork.size, timeout},
		);
	}
}

/**
 * Wait for an event's extension promises without ever rejecting: a rejected
 * `waitUntil()` promise is logged here (an async listener's own rejection is
 * already logged when it is absorbed). The returned promise is tracked so
 * shutdown can drain it.
 */
function settleExtensions(event: ShovelExtendableEvent): Promise<void> {
	const promises = event.getPromises();
	if (promises.length === 0) return Promise.resolve();
	const settled = Promise.all(
		promises.map((promise) =>
			Promise.resolve(promise).then(undefined, (error: unknown) => {
				getLogger(["shovel", "platform"]).error(
					"A {type} waitUntil() promise rejected: {error}",
					{type: event.type, error},
				);
			}),
		),
	).then(() => {});
	pendingMessageWork.add(settled);
	void settled.then(() => pendingMessageWork.delete(settled));
	return settled;
}

/**
 * How long a connection's messages wait for its `websocketopen` handlers.
 * Open runs once, so waiting on it is cheap; the bound keeps a handler
 * whose promise never settles from holding the connection's messages (and
 * its close) forever. After it, messages are delivered and the open work
 * carries on in the background.
 */
const WEBSOCKET_OPEN_TIMEOUT = 10_000;

/**
 * Dispatch `websocketopen` for a connection whose socket is now live.
 * Adapters enqueue it on the connection's ordered dispatch before any frame.
 *
 * The returned promise settles once the open handlers' extension promises
 * do (an async listener's returned promise and its `waitUntil()`s), so an
 * ordered queue awaiting it delivers no message until open has finished,
 * including work after an `await`. It never rejects, and it settles after
 * at most WEBSOCKET_OPEN_TIMEOUT ms.
 */
export function dispatchWebSocketOpen(
	registration: ShovelServiceWorkerRegistration,
	connection: ShovelWebSocketConnection,
	platformWaitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
	const event = new ShovelWebSocketOpenEvent(connection, platformWaitUntil);
	registration.dispatchEvent(event);
	event[kEndDispatchPhase]();
	const settled = settleExtensions(event);
	if (event.getPromises().length === 0) return settled;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			getLogger(["shovel", "platform"]).warn(
				"websocketopen for connection {id} has not settled after {timeout}ms; " +
					"delivering its messages without waiting further",
				{id: connection.id, timeout: WEBSOCKET_OPEN_TIMEOUT},
			);
			resolve();
		}, WEBSOCKET_OPEN_TIMEOUT);
	});
	return Promise.race([settled, timedOut]).finally(() => clearTimeout(timer));
}

/**
 * Dispatch a `websocketmessage` event on the registration. Called by platform
 * adapters when a frame arrives on an accepted connection.
 *
 * Does nothing once the connection is closed. A client that ignores the close
 * frame can go on sending, and one the app has just closed (banned, signed
 * out) must not still be heard, including in frames queued before the close.
 */
export function dispatchWebSocketMessage(
	registration: ShovelServiceWorkerRegistration,
	connection: ShovelWebSocketConnection,
	data: string | ArrayBuffer,
	platformWaitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
	if (connection._isClosed()) return Promise.resolve();
	const event = new ShovelWebSocketMessageEvent(
		connection,
		data,
		platformWaitUntil,
	);
	registration.dispatchEvent(event);
	event[kEndDispatchPhase]();
	// Track (but do NOT await) the handler's extension promises: awaiting them
	// inside the per-connection ordered chain would let one slow background
	// task head-of-line block every later frame. Synchronous handler execution
	// already preserves frame order; tracking lets shutdown drain the
	// background work so an `await db.insert(...)` isn't truncated at exit.
	void settleExtensions(event);
	return Promise.resolve();
}

/**
 * Dispatch a `websocketclose` event on the registration. Adapters invoke this
 * exactly once per accepted connection; subscription teardown is handled
 * internally after all handlers have observed the close.
 */
export async function dispatchWebSocketClose(
	registration: ShovelServiceWorkerRegistration,
	connection: ShovelWebSocketConnection,
	code: number,
	reason: string,
	wasClean: boolean,
): Promise<void> {
	const event = new ShovelWebSocketCloseEvent(
		connection,
		code,
		reason,
		wasClean,
	);
	// The socket is gone: silence this connection's own BC forwarding before
	// handlers run (subscriptions release after, so handler publishes still
	// reach everyone else).
	connection._markClosed();
	try {
		registration.dispatchEvent(event);
		event[kEndDispatchPhase]();
		await Promise.allSettled(event.getPromises());
	} finally {
		// Release BC subscriptions *after* handlers have run, so a close handler
		// could (in principle) still publish to a channel and reach other
		// connections. The connection itself is no longer useful — callers
		// drop their local registry entry in their own `finally` blocks.
		connection._releaseSubscriptions();
	}
}

const kRegistrations = Symbol("registrations");

export interface ShovelServiceWorkerContainer {
	[kRegistrations]: Map<string, ShovelServiceWorkerRegistration>;
}

/**
 * ShovelServiceWorkerContainer - Internal implementation of ServiceWorkerContainer
 * This is the registry that manages multiple ServiceWorkerRegistrations by scope
 * Note: Standard ServiceWorkerContainer has no constructor - instances are created internally
 */
export class ShovelServiceWorkerContainer
	extends EventTarget
	implements ServiceWorkerContainer {
	readonly controller: ServiceWorker | null;
	readonly ready: Promise<ServiceWorkerRegistration>;

	// Event handlers required by Web API
	oncontrollerchange: ((ev: Event) => any) | null;
	onmessage: ((ev: MessageEvent) => any) | null;
	onmessageerror: ((ev: MessageEvent) => any) | null;

	constructor() {
		super();
		this[kRegistrations] = new Map<string, ShovelServiceWorkerRegistration>();
		this.controller = null;
		this.oncontrollerchange = null;
		this.onmessage = null;
		this.onmessageerror = null;
		// Create default registration for root scope
		const defaultRegistration = new ShovelServiceWorkerRegistration("/", "/");
		this[kRegistrations].set("/", defaultRegistration);
		this.ready = Promise.resolve(defaultRegistration);
	}

	/**
	 * Get registration for a specific scope
	 */
	async getRegistration(
		scope = "/",
	): Promise<ServiceWorkerRegistration | undefined> {
		return this[kRegistrations].get(scope);
	}

	/**
	 * Get all registrations
	 */
	async getRegistrations(): Promise<ServiceWorkerRegistration[]> {
		return Array.from(this[kRegistrations].values());
	}

	/**
	 * Register a new ServiceWorker for a specific scope
	 */
	async register(
		scriptURL: string | URL,
		options?: {
			scope?: string;
			type?: "classic" | "module";
			updateViaCache?: "imports" | "all" | "none";
		},
	): Promise<ServiceWorkerRegistration> {
		const url = typeof scriptURL === "string"
			? scriptURL
			: scriptURL.toString();
		const scope = normalizeScope(options?.scope || "/");

		// Check if registration already exists for this scope
		let registration = this[kRegistrations].get(scope);

		if (registration) {
			// Update existing registration with new script
			registration[kServiceWorker].scriptURL = url;
			setState(registration[kServiceWorker], "parsed");
		} else {
			// Create new registration
			registration = new ShovelServiceWorkerRegistration(scope, url);
			this[kRegistrations].set(scope, registration);

			// Dispatch updatefound event
			this.dispatchEvent(new Event("updatefound"));
		}

		return registration;
	}

	/**
	 * Unregister a ServiceWorker registration
	 */
	async unregister(scope: string): Promise<boolean> {
		const registration = this[kRegistrations].get(scope);
		if (registration) {
			await registration.unregister();
			this[kRegistrations].delete(scope);
			return true;
		}
		return false;
	}

	/**
	 * Install and activate all registrations
	 */
	async installAll(): Promise<void> {
		const installations = Array.from(this[kRegistrations].values()).map(
			async (registration) => {
				await runLifecycle(registration);
			},
		);

		// Wrap with timeout to prevent hangs if any registration hangs
		await promiseWithTimeout(
			Promise.all(installations),
			65000,
			"ServiceWorker installAll timed out after 65s - some registrations failed to install/activate",
		);
	}

	/**
	 * Get list of all scopes
	 */
	getScopes(): string[] {
		return Array.from(this[kRegistrations].keys());
	}

	startMessages(): void {
		// No-op in server context
	}

	// Events: controllerchange, message, messageerror, updatefound
}

/**
 * Normalize scope to ensure it starts and ends correctly
 */
function normalizeScope(scope: string): string {
	// Ensure scope starts with /
	if (!scope.startsWith("/")) {
		scope = "/" + scope;
	}

	// Ensure scope ends with / unless it's the root
	if (scope !== "/" && !scope.endsWith("/")) {
		scope = scope + "/";
	}

	return scope;
}

/**
 * Notification interface for push notifications (server context stubs)
 */
export class Notification extends EventTarget {
	static permission: "default" | "denied" | "granted";

	readonly actions: readonly NotificationAction[];
	readonly badge: string;
	readonly body: string;
	readonly data: any;
	readonly dir: "auto" | "ltr" | "rtl";
	readonly icon: string;
	readonly image: string;
	readonly lang: string;
	readonly renotify: boolean;
	readonly requireInteraction: boolean;
	readonly silent: boolean;
	readonly tag: string;
	readonly timestamp: number;
	readonly title: string;
	readonly vibrate: readonly number[];

	// Event handlers required by Web API
	onclick: ((ev: Event) => any) | null;
	onclose: ((ev: Event) => any) | null;
	onerror: ((ev: Event) => any) | null;
	onshow: ((ev: Event) => any) | null;

	constructor(title: string, options: NotificationOptions = {}) {
		super();
		this.title = title;
		this.actions = Object.freeze([...(options.actions || [])]);
		this.badge = options.badge || "";
		this.body = options.body || "";
		this.data = options.data;
		this.dir = options.dir || "auto";
		this.icon = options.icon || "";
		this.image = options.image || "";
		this.lang = options.lang || "";
		this.renotify = options.renotify || false;
		this.requireInteraction = options.requireInteraction || false;
		this.silent = options.silent || false;
		this.tag = options.tag || "";
		this.timestamp = options.timestamp || Date.now();
		this.vibrate = Object.freeze([...(options.vibrate || [])]);
		this.onclick = null;
		this.onclose = null;
		this.onerror = null;
		this.onshow = null;
	}

	static async requestPermission(): Promise<"default" | "denied" | "granted"> {
		return "denied";
	}

	close(): void {
		(self as any).loggers
			.open("platform")
			.warn("Notification.close() not supported in server context");
	}

	// Events: click, close, error, show
}

// Initialize static property
Notification.permission = "denied";

/**
 * NotificationEvent for notification interactions
 */
export interface NotificationEventInit extends EventInit {
	action?: string;
	notification: Notification;
	reply?: string | null;
}

export class NotificationEvent extends ShovelExtendableEvent {
	readonly action: string;
	readonly notification: Notification;
	readonly reply: string | null;

	constructor(type: string, eventInitDict: NotificationEventInit) {
		super(type, eventInitDict);
		this.action = eventInitDict.action ?? "";
		this.notification = eventInitDict.notification;
		this.reply = eventInitDict.reply ?? null;
	}
}

/**
 * PushEvent for push message handling
 */
export interface PushEventInit extends EventInit {
	data?: PushMessageData | null;
}

export class PushEvent extends ShovelExtendableEvent {
	readonly data: PushMessageData | null;

	constructor(type: string, eventInitDict?: PushEventInit) {
		super(type, eventInitDict);
		this.data = eventInitDict?.data ?? null;
	}
}

const kData = Symbol("data");

export interface ShovelPushMessageData {
	[kData]: any;
}

/**
 * ShovelPushMessageData - Internal implementation of PushMessageData
 * Note: Standard PushMessageData has no constructor - instances are created internally
 */
export class ShovelPushMessageData implements PushMessageData {
	constructor(data: any) {
		this[kData] = data;
	}

	arrayBuffer(): ArrayBuffer {
		if (this[kData] instanceof ArrayBuffer) {
			return this[kData];
		}
		return new TextEncoder().encode(this[kData]).buffer;
	}

	blob(): Blob {
		return new Blob([this.arrayBuffer()]);
	}

	bytes(): Uint8Array<ArrayBuffer> {
		return new Uint8Array(this.arrayBuffer()) as Uint8Array<ArrayBuffer>;
	}

	json(): any {
		return JSON.parse(this.text());
	}

	text(): string {
		if (typeof this[kData] === "string") {
			return this[kData];
		}
		return new TextDecoder().decode(this[kData]);
	}
}

/**
 * SyncEvent for background sync
 */
export interface SyncEventInit extends EventInit {
	tag: string;
	lastChance?: boolean;
}

export class SyncEvent extends ShovelExtendableEvent {
	readonly tag: string;
	readonly lastChance: boolean;

	constructor(type: string, eventInitDict: SyncEventInit) {
		super(type, eventInitDict);
		this.tag = eventInitDict.tag;
		this.lastChance = eventInitDict.lastChance ?? false;
	}
}

// Supporting types (these would normally come from lib.dom.d.ts)
interface NotificationAction {
	action: string;
	title: string;
	icon?: string;
}

interface NotificationOptions {
	actions?: NotificationAction[];
	badge?: string;
	body?: string;
	data?: any;
	dir?: "auto" | "ltr" | "rtl";
	icon?: string;
	image?: string;
	lang?: string;
	renotify?: boolean;
	requireInteraction?: boolean;
	silent?: boolean;
	tag?: string;
	timestamp?: number;
	vibrate?: number[];
}

// ============================================================================
// ServiceWorkerGlobals - ServiceWorker Global Scope Implementation
// ============================================================================

export interface ServiceWorkerGlobalsOptions {
	/** ServiceWorker registration instance */
	registration: ServiceWorkerRegistration;

	/** Directory storage (file system access) - REQUIRED */
	directories: DirectoryStorage;

	/** Databases configured in shovel.json - OPTIONAL */
	zenDB?: ZenDBFactory;

	/**
	 * Database storage - OPTIONAL
	 * @deprecated Use zenDB
	 */
	databases?: DatabaseStorage;

	/** Logger storage (logging access) - REQUIRED */
	loggers: LoggerStorage;

	/** Cache storage (required by ServiceWorkerGlobalScope) - REQUIRED */
	caches: CacheStorage;

	/** IndexedDB factory - OPTIONAL */
	indexedDB?: IDBFactory;

	/** Development mode flag */
	isDevelopment?: boolean;
}

/**
 * Base class for all worker global scopes
 * Part of the Web Worker standard - used for worker context detection
 */
export class WorkerGlobalScope {}

/**
 * Global scope for dedicated workers
 * Part of the Web Worker standard - extends WorkerGlobalScope
 */
export class DedicatedWorkerGlobalScope extends WorkerGlobalScope {}

const kIsDevelopment = Symbol("isDevelopment");
const kOriginals = Symbol("originals");

export interface ServiceWorkerGlobals {
	[kIsDevelopment]: boolean;
	[kOriginals]: Record<PatchedKey, unknown>;
}

/**
 * ServiceWorkerGlobals - Installs ServiceWorker globals onto globalThis
 *
 * This class holds ServiceWorker API implementations (caches, directories, clients, etc.)
 * and patches them onto globalThis via install(). It maintains the browser invariant
 * that self === globalThis while providing ServiceWorker APIs.
 *
 * Use restore() to revert all patches (useful for testing).
 */
export class ServiceWorkerGlobals {
	// Self-reference (standard in ServiceWorkerGlobalScope)
	// Type assertion: we provide a compatible subset of WorkerGlobalScope
	readonly self: any;

	// ServiceWorker standard properties
	// Our custom ServiceWorkerRegistration provides core functionality compatible with the Web API
	readonly registration: ServiceWorkerRegistration;

	// Storage APIs
	readonly caches: CacheStorage;
	readonly directories: DirectoryStorage;
	readonly zenDB?: ZenDBFactory;

	/** @deprecated Use zenDB */
	readonly databases?: DatabaseStorage;
	readonly loggers: LoggerStorage;

	// Clients API
	// Our custom Clients implementation provides core functionality compatible with the Web API
	readonly clients: Clients;

	readonly serviceWorker: any;

	// WorkerGlobalScope required properties (stubs for server context)
	readonly location: WorkerLocation;
	readonly navigator: WorkerNavigator;
	readonly fonts: FontFaceSet;
	readonly indexedDB: IDBFactory;
	readonly isSecureContext: boolean;
	readonly crossOriginIsolated: boolean;
	readonly origin: string;
	readonly performance: Performance;
	readonly crypto: Crypto;

	// Event handlers required by ServiceWorkerGlobalScope
	// Use Web API types (not our custom implementations) for event handler signatures
	onactivate:
		((this: ServiceWorkerGlobalScope, ev: globalThis.ExtendableEvent) => any) |
		null;

	oncookiechange: ((this: ServiceWorkerGlobalScope, ev: Event) => any) | null;
	onfetch:
		((this: ServiceWorkerGlobalScope, ev: globalThis.FetchEvent) => any) | null;

	oninstall:
		((this: ServiceWorkerGlobalScope, ev: globalThis.ExtendableEvent) => any) |
		null;

	onmessage:
		((
			this: ServiceWorkerGlobalScope,
			ev: globalThis.ExtendableMessageEvent,
		) => any) | null;

	onmessageerror:
		((this: ServiceWorkerGlobalScope, ev: MessageEvent) => any) | null;

	onnotificationclick:
		((
			this: ServiceWorkerGlobalScope,
			ev: globalThis.NotificationEvent,
		) => any) |
		null;

	onnotificationclose:
		((
			this: ServiceWorkerGlobalScope,
			ev: globalThis.NotificationEvent,
		) => any) |
		null;

	onpush:
		((this: ServiceWorkerGlobalScope, ev: globalThis.PushEvent) => any) | null;

	onpushsubscriptionchange:
		((this: ServiceWorkerGlobalScope, ev: Event) => any) | null;

	onsync: ((this: ServiceWorkerGlobalScope, ev: SyncEvent) => any) | null;

	// WorkerGlobalScope event handlers (inherited by ServiceWorkerGlobalScope)
	onerror: OnErrorEventHandlerNonNull | null;
	onlanguagechange: ((ev: Event) => any) | null;
	onoffline: ((ev: Event) => any) | null;
	ononline: ((ev: Event) => any) | null;
	onrejectionhandled: ((ev: PromiseRejectionEvent) => any) | null;
	onunhandledrejection: ((ev: PromiseRejectionEvent) => any) | null;

	constructor(options: ServiceWorkerGlobalsOptions) {
		// Save originals for all keys we'll patch (for restore())
		const g = globalThis as Record<string, unknown>;
		this[kOriginals] = {} as Record<PatchedKey, unknown>;
		for (const key of PATCHED_KEYS) {
			this[kOriginals][key] = g[key];
		}

		this.self = globalThis;
		this.registration = options.registration;
		this.caches = options.caches;
		this.directories = options.directories;
		this.zenDB = options.zenDB;
		this.databases = options.databases;
		this.loggers = options.loggers;
		this[kIsDevelopment] = options.isDevelopment ?? false;

		// Create clients API implementation
		this.clients = createClientsAPI();

		// Initialize Web API properties
		// Note: cookieStore is per-request and retrieved via AsyncLocalStorage getter
		this.serviceWorker = null;
		this.location = {} as WorkerLocation;
		this.navigator = {} as WorkerNavigator;
		this.fonts = {} as FontFaceSet;
		this.indexedDB = options.indexedDB ?? ({} as IDBFactory);
		this.isSecureContext = true;
		this.crossOriginIsolated = false;
		this.origin = "";
		this.performance = {} as Performance;
		this.crypto = {} as Crypto;

		// Initialize event handlers
		this.onactivate = null;
		this.oncookiechange = null;
		this.onfetch = null;
		this.oninstall = null;
		this.onmessage = null;
		this.onmessageerror = null;
		this.onnotificationclick = null;
		this.onnotificationclose = null;
		this.onpush = null;
		this.onpushsubscriptionchange = null;
		this.onsync = null;
		this.onerror = null;
		this.onlanguagechange = null;
		this.onoffline = null;
		this.ononline = null;
		this.onrejectionhandled = null;
		this.onunhandledrejection = null;
	}

	// Web API required properties
	// Note: Using RequestCookieStore but typing as any for flexibility with global CookieStore type
	// cookieStore is retrieved from AsyncContext for per-request isolation
	get cookieStore(): any {
		return cookieStoreStorage.get();
	}

	// WorkerGlobalScope methods (stubs for server context)
	importScripts(..._urls: Array<string | URL>): void {
		(self as any).loggers
			.open("platform")
			.warn("importScripts() not supported in server context");
	}

	atob(data: string): string {
		return globalThis.atob(data);
	}

	btoa(data: string): string {
		return globalThis.btoa(data);
	}

	clearInterval(id: number): void {
		globalThis.clearInterval(id);
	}

	clearTimeout(id: number): void {
		globalThis.clearTimeout(id);
	}

	createImageBitmap(..._args: any[]): Promise<ImageBitmap> {
		throw new Error(
			"[ServiceWorker] createImageBitmap() not supported in server context",
		);
	}

	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		// Determine URL string from input
		const urlString = typeof input === "string"
			? input
			: input instanceof URL ? input.href : input.url;

		// Check if relative URL (self-fetch)
		const isRelative = urlString.startsWith("/") || urlString.startsWith("./");

		if (!isRelative) {
			// Absolute URL - use network (original fetch to avoid recursion)
			const originalFetch = this[kOriginals].fetch as typeof fetch;
			return originalFetch(input, init);
		}

		// Relative URL - route internally through our own fetch handler
		const currentDepth = fetchDepthStorage.get() ?? 0;
		if (currentDepth >= MAX_FETCH_DEPTH) {
			return Promise.reject(
				new Error(`Maximum self-fetch depth (${MAX_FETCH_DEPTH}) exceeded`),
			);
		}

		// Create request with a base URL for the relative path
		// The actual host doesn't matter since we're routing internally
		const request = new Request(new URL(urlString, "http://localhost"), init);

		// Route through our own handler with incremented depth
		return fetchDepthStorage.run(currentDepth + 1, () => {
			return dispatchRequest(
				this.registration as ShovelServiceWorkerRegistration,
				request,
			);
		});
	}

	queueMicrotask(callback: VoidFunction): void {
		globalThis.queueMicrotask(callback);
	}

	reportError(e: any): void {
		getLogger(["shovel", "platform"]).error`reportError: ${e}`;
	}

	setInterval(handler: TimerHandler, timeout?: number, ...args: any[]): number {
		return globalThis.setInterval(handler as any, timeout, ...args) as any;
	}

	setTimeout(handler: TimerHandler, timeout?: number, ...args: any[]): number {
		return globalThis.setTimeout(handler as any, timeout, ...args) as any;
	}

	structuredClone<T>(value: T, options?: StructuredSerializeOptions): T {
		return globalThis.structuredClone(value, options);
	}

	/**
	 * Standard ServiceWorker skipWaiting() implementation
	 * Allows the ServiceWorker to activate immediately
	 */
	async skipWaiting(): Promise<void> {
		getLogger(["shovel", "platform"]).debug("skipWaiting() called");
		if (!this[kIsDevelopment]) {
			getLogger(["shovel", "platform"]).debug(
				"skipWaiting() - production graceful restart not implemented",
			);
			// In production, this would normally activate the waiting worker
			// For Shovel, production restart logic could be implemented here
		}
	}

	/**
	 * Event target delegation - ServiceWorker events go to registration,
	 * other events (like "message" for worker threads) go to native handler
	 */
	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | AddEventListenerOptions,
	): void {
		if (!listener) return;

		if (isServiceWorkerEvent(type)) {
			this.registration.addEventListener(type, listener, options);
		} else {
			// Other events (e.g., "message" for worker threads) go to native
			const original = this[kOriginals]
				.addEventListener as EventTarget["addEventListener"];
			if (original) {
				original.call(globalThis, type, listener, options);
			}
		}
	}

	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | EventListenerOptions,
	): void {
		if (!listener) return;

		if (isServiceWorkerEvent(type)) {
			this.registration.removeEventListener(type, listener, options);
		} else {
			const original = this[kOriginals]
				.removeEventListener as typeof removeEventListener;
			if (original) {
				original.call(globalThis, type as any, listener, options);
			}
		}
	}

	dispatchEvent(event: Event): boolean {
		if (isServiceWorkerEvent(event.type)) {
			return this.registration.dispatchEvent(event);
		}
		// Other events go to native
		const original = this[kOriginals].dispatchEvent as typeof dispatchEvent;
		if (original) {
			return original.call(globalThis, event);
		}
		return false;
	}

	/**
	 * Install this scope as the global scope
	 * Patches globalThis with ServiceWorker globals while maintaining self === globalThis
	 */
	install(): void {
		const g = globalThis as Record<string, unknown>;

		// Install standard Worker global scope constructors for detection
		// This allows standard detection: typeof WorkerGlobalScope !== 'undefined'
		g.WorkerGlobalScope = WorkerGlobalScope;
		g.DedicatedWorkerGlobalScope = DedicatedWorkerGlobalScope;

		// Ensure self === globalThis (Node.js workers don't have self by default)
		// This maintains browser parity where self and globalThis are the same object
		if (typeof g.self === "undefined") {
			g.self = globalThis;
		}

		// Event delegation to registration
		g.addEventListener = this.addEventListener.bind(this);
		g.removeEventListener = this.removeEventListener.bind(this);
		g.dispatchEvent = this.dispatchEvent.bind(this);

		// Storage APIs
		g.caches = this.caches;
		g.directories = this.directories;
		if (this.zenDB) {
			g.zenDB = this.zenDB;
		}
		if (this.databases) {
			g.databases = this.databases;
		}
		g.loggers = this.loggers;
		g.indexedDB = this.indexedDB;

		// ServiceWorker APIs
		g.registration = this.registration;
		g.skipWaiting = this.skipWaiting.bind(this);
		g.clients = this.clients;

		// Override global fetch to use internal routing for relative URLs
		// This ensures cache.add(), libraries, etc. all benefit from self-fetch
		g.fetch = this.fetch.bind(this);

		// Install cookieStore getter (per-request via AsyncContext)
		Object.defineProperty(g, "cookieStore", {
			get: () => cookieStoreStorage.get(),
			configurable: true,
		});

		// Communication APIs
		g.BroadcastChannel = ShovelBroadcastChannel;
	}

	/**
	 * Restore original globals (for testing)
	 * Reverts all patched globals to their original values
	 */
	restore(): void {
		const g = globalThis as Record<string, unknown>;
		for (const key of PATCHED_KEYS) {
			const original = this[kOriginals][key];
			if (original === undefined) {
				delete g[key];
			} else {
				g[key] = original;
			}
		}
	}
}

/**
 * Create Clients API implementation
 * Note: HTTP requests are stateless, so most client operations are no-ops
 */
function createClientsAPI(): Clients {
	return new ShovelClients();
}

// ============================================================================
// Worker Runtime Initialization
// ============================================================================

/** Cache provider configuration */
export interface CacheConfig {
	/** Reified implementation (class or factory from build-time code generation) */
	impl?: (new (name: string, options?: any) => Cache) |
		((name: string, options?: any) => Cache);

	/** Additional options passed to the constructor */
	[key: string]: unknown;
}

/** Directory (filesystem) provider configuration */
export interface DirectoryConfig {
	/** Reified implementation (class or factory from build-time code generation) */
	impl?: (new (name: string, options?: any) => FileSystemDirectoryHandle) |
		((name: string, options?: any) => FileSystemDirectoryHandle);

	/** Custom path for filesystem directories */
	path?: string;

	/** Additional options passed to the constructor */
	[key: string]: unknown;
}

/** Shovel application configuration (from shovel.json) */
export interface ShovelConfig {
	port?: number;
	host?: string;
	workers?: number;
	platform?: string;
	logging?: LoggingConfig;
	caches?: Record<string, CacheConfig>;
	directories?: Record<string, DirectoryConfig>;
	databases?: Record<string, DatabaseConfig>;
	broadcastChannel?: {
		impl?: (new (options: Record<string, unknown>) => BroadcastChannelBackend) |
			((options: Record<string, unknown>) => BroadcastChannelBackend);
		[key: string]: unknown;
	};
	indexedDB?: IndexedDBConfig;
}

export interface IndexedDBConfig {
	/** The IDBBackend implementation class */
	impl?: new (...args: any[]) => any;

	/** Path for file-based backends (SQLite) */
	path?: string;
}

// ============================================================================
// Directory Factory
// ============================================================================

/**
 * Match a name against pattern-keyed config.
 * Tries exact match first, then glob-like patterns (* for wildcards).
 */
function matchPattern<T>(
	name: string,
	patterns: Record<string, T>,
): T | undefined {
	// Exact match first
	if (patterns[name]) return patterns[name];

	// Try pattern matching
	for (const [pattern, value] of Object.entries(patterns)) {
		if (pattern.includes("*")) {
			const regex = new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
			if (regex.test(name)) return value;
		}
	}

	return undefined;
}

/**
 * Check if a value is a class (has prototype) vs a plain function.
 * Used to determine whether to use `new` or call directly.
 */
function isClass(fn: unknown): fn is new (...args: any[]) => any {
	return typeof fn === "function" && fn.prototype !== undefined;
}

/**
 * Creates a directory factory function for CustomDirectoryStorage.
 *
 * Configs must have impl pre-imported (from generated config module).
 * Paths are expected to be already resolved at build time by the path syntax parser.
 * Runtime paths (like [tmpdir]) are evaluated as expressions in the generated config.
 */
export function createDirectoryFactory(
	configs: Record<string, DirectoryConfig>,
): (name: string) => Promise<FileSystemDirectoryHandle> {
	return async (name: string): Promise<FileSystemDirectoryHandle> => {
		const config = matchPattern(name, configs);
		if (!config) {
			throw new Error(
				`Directory "${name}" is not configured. Available directories: ${Object.keys(configs).join(", ") || "(none)"}`,
			);
		}

		const {impl, ...dirOptions} = config;
		if (!impl) {
			throw new Error(
				`Directory "${name}" has no impl. Ensure the directory module is configured.`,
			);
		}

		// Detect class vs factory function
		if (isClass(impl)) {
			return new impl(name, dirOptions);
		} else {
			return impl(name, dirOptions);
		}
	};
}

// ============================================================================
// Cache Factory
// ============================================================================

export interface CacheFactoryOptions {
	/** Cache configurations with pre-imported CacheClass (from generated config module) */
	configs: Record<string, CacheConfig>;

	/** If true, use PostMessageCache (for workers communicating with main thread) */
	usePostMessage?: boolean;
}

/**
 * Creates a cache factory function for CustomCacheStorage.
 * Configs must have impl pre-imported (from generated config module).
 */
export function createCacheFactory(
	options: CacheFactoryOptions,
): (name: string) => Promise<Cache> {
	const {configs, usePostMessage = false} = options;

	return async (name: string): Promise<Cache> => {
		// For PostMessageCache in workers (forwards to main thread)
		if (usePostMessage) {
			return new PostMessageCache(name);
		}

		const config = matchPattern(name, configs);
		if (!config) {
			throw new Error(
				`Cache "${name}" is not configured. Available caches: ${Object.keys(configs).join(", ") || "(none)"}`,
			);
		}

		const {impl, ...cacheOptions} = config;
		if (!impl) {
			throw new Error(
				`Cache "${name}" has no impl. Ensure the cache module is configured.`,
			);
		}

		// Detect class vs factory function
		if (isClass(impl)) {
			return new impl(name, cacheOptions);
		} else {
			return impl(name, cacheOptions);
		}
	};
}

// ============================================================================
// Worker Runtime API
// ============================================================================

/**
 * Worker message types for the message loop
 */
export interface WorkerRequestMessage {
	type: "request";
	request: {
		url: string;
		method: string;
		headers: Record<string, string>;
		body?: ArrayBuffer | null;
	};
	// eslint-disable-next-line acrocase/acrocase -- wire field shared with packages/cache/src/postmessage.ts
	requestID: number;
}

export interface WorkerResponseMessage {
	type: "response";
	response: {
		status: number;
		statusText: string;
		// Entries rather than a record so repeated headers (Set-Cookie) survive
		headers: Array<[string, string]>;
		body: ArrayBuffer;
	};
	// eslint-disable-next-line acrocase/acrocase -- wire field shared with packages/cache/src/postmessage.ts
	requestID: number;
}

export interface WorkerErrorMessage {
	type: "error";
	error: string;
	stack?: string;
	// eslint-disable-next-line acrocase/acrocase -- wire field shared with packages/cache/src/postmessage.ts
	requestID?: number;
}

/**
 * Options for initializing the worker runtime
 */
export interface InitWorkerRuntimeOptions {
	/** Shovel configuration (from shovel:config) */
	config: ShovelConfig;

	// Whether to use PostMessageCache for cache operations (default: true).
	// Set to false when the worker handles requests directly (no message loop).
	usePostMessage?: boolean;
}

/**
 * Result from initializing the worker runtime
 */
export interface InitWorkerRuntimeResult {
	/** The ServiceWorker registration instance */
	registration: ShovelServiceWorkerRegistration;

	/** The installed ServiceWorkerGlobals scope */
	scope: ServiceWorkerGlobals;

	/** Cache storage instance */
	caches: CustomCacheStorage;

	/** Directory storage instance */
	directories: CustomDirectoryStorage;

	/** The factory behind self.zenDB (if databases are configured) */
	databases?: ZenDBFactory;

	/** Logger storage instance */
	loggers: CustomLoggerStorage;
}

/**
 * Initialize the worker runtime environment.
 * Sets up ServiceWorkerGlobals, caches, directories, and logging.
 *
 * This should be called at the top of a worker entry point before importing user code.
 *
 * @example
 * ```typescript
 * import {config} from "shovel:config";
 * import {initWorkerRuntime, runLifecycle, startWorkerMessageLoop} from "@b9g/platform/runtime";
 *
 * const {registration} = await initWorkerRuntime({config});
 *
 * // Import user code (registers event handlers)
 * await import("./server.js");
 *
 * // Run lifecycle and start message loop
 * await runLifecycle(registration);
 * startWorkerMessageLoop(registration);
 * ```
 */
export async function initWorkerRuntime(
	options: InitWorkerRuntimeOptions,
): Promise<InitWorkerRuntimeResult> {
	const {config, usePostMessage = true} = options;
	const runtimeLogger = getLogger(["shovel", "platform"]);

	// Configure logging if specified
	if (config?.logging) {
		await configureLogging(config.logging);
	}

	runtimeLogger.debug("Initializing worker runtime");

	// Create cache storage (PostMessage for message-loop workers, direct for server-in-worker)
	const caches = new CustomCacheStorage(
		createCacheFactory({configs: config?.caches ?? {}, usePostMessage}),
	);

	// Create directory storage - paths are already resolved at build time
	const directories = new CustomDirectoryStorage(
		createDirectoryFactory(config?.directories ?? {}),
	);

	// Create the database factory if configured
	let databases: ZenDBFactory | undefined;
	if (config?.databases && Object.keys(config.databases).length > 0) {
		const factory = createDatabaseFactory(config.databases);
		databases = new ZenDBFactory(factory);
	}

	// Create logger storage
	const loggers =
		new CustomLoggerStorage((categories) => getLogger(categories));

	// Create IndexedDB factory if configured
	let indexedDB: IDBFactory | undefined;
	const indexedDBConfig = config?.indexedDB;
	if (indexedDBConfig?.impl) {
		const BackendClass = indexedDBConfig.impl;
		const backend = indexedDBConfig.path
			? new BackendClass(indexedDBConfig.path)
			: new BackendClass();
		// Dynamically import to avoid hard dependency
		const {IDBFactory: IDBFactoryImpl} = await import("@b9g/indexeddb");
		indexedDB = new IDBFactoryImpl(backend) as unknown as IDBFactory;
	}

	// Create registration and scope
	const registration = new ShovelServiceWorkerRegistration();
	const scope = new ServiceWorkerGlobals({
		registration,
		caches,
		directories,
		zenDB: databases,
		databases: databases && new CustomDatabaseStorage(databases),
		loggers,
		indexedDB,
	});

	// Install ServiceWorker globals
	scope.install();

	// Set up broadcast channel backend if configured
	const broadcastChannelConfig = config?.broadcastChannel;
	if (broadcastChannelConfig?.impl) {
		const {impl, ...bcOptions} = broadcastChannelConfig;
		const opts = bcOptions as Record<string, unknown>;
		const bcBackend = isClass(impl)
			? new impl(opts)
			: (impl as (options: Record<string, unknown>) => BroadcastChannelBackend)(
				opts,
			);
		setBroadcastChannelBackend(bcBackend);
	}

	runtimeLogger.debug("Worker runtime initialized");

	return {registration, scope, caches, directories, databases, loggers};
}

/**
 * Options for the worker message loop
 */
export interface WorkerMessageLoopOptions {
	registration: ShovelServiceWorkerRegistration;
	databases?: ZenDBFactory;
	caches?: CacheStorage;
}

/**
 * Start the worker message loop for handling requests.
 * This function sets up message handling for request/response communication
 * with the main thread via postMessage.
 *
 * @param options - The registration and resources to manage
 */
export function startWorkerMessageLoop(
	options: ShovelServiceWorkerRegistration | WorkerMessageLoopOptions,
): void {
	// Support both old signature (just registration) and new signature (options object)
	const registration = options instanceof ShovelServiceWorkerRegistration
		? options
		: options.registration;
	const databases = options instanceof ShovelServiceWorkerRegistration
		? undefined
		: options.databases;

	const messageLogger = getLogger(["shovel", "platform"]);
	const workerId = Math.random().toString(36).substring(2, 8);

	/**
	 * Send a message to the main thread
	 */
	function sendMessage(message: any, transfer?: Transferable[]): void {
		if (transfer && transfer.length > 0) {
			postMessage(message, transfer);
		} else {
			postMessage(message);
		}
	}

	/**
	 * Worker-local registry: connectionID → the ShovelWebSocketConnection that
	 * owns it. Populated on upgrade, consulted on inbound ws:message/ws:close.
	 */
	const wsConnections = new Map<string, ShovelWebSocketConnection>();

	/**
	 * Connections whose socket the supervisor has reported live (ws:open).
	 * A connection that is accepted but never opens (the client went away
	 * during the handshake, the request timed out, the handshake failed) is
	 * dropped on its ws:close without dispatching any event, as in direct
	 * mode.
	 */
	const wsOpened = new Set<string>();

	/**
	 * Per-connection ordered dispatch queues to serialize message delivery.
	 */
	const wsDispatch = createOrderedDispatch();

	/**
	 * Handle a fetch request
	 */
	async function handleFetchRequest(
		message: WorkerRequestMessage,
	): Promise<void> {
		try {
			const request = new Request(message.request.url, {
				method: message.request.method,
				headers: message.request.headers,
				body: message.request.body,
			});

			// Pool-mode relay: outbound frames from the worker are posted to
			// the supervisor which owns the real socket.
			const wsRelay: WebSocketRelay = {
				send(id, data) {
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					sendMessage({type: "ws:send", connectionID: id, data});
				},
				close(id, code, reason) {
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					sendMessage({type: "ws:close", connectionID: id, code, reason});
				},
			};

			// The connection exists only once the handler accepts the upgrade,
			// and nothing can be sent or subscribed on it until websocketopen
			const {event, response} = await dispatchFetchEvent(
				registration,
				request,
				{wsRelay},
			);

			const upgradeConn = event[kGetUpgradeResult]();
			if (upgradeConn) {
				// Can throw, on a cookie that can't be encoded: before the
				// connection is registered, so that it isn't left behind
				const setCookieHeaders = event.cookieStore.hasChanges()
					? event.cookieStore.getSetCookieHeaders()
					: undefined;
				wsConnections.set(upgradeConn.id, upgradeConn);
				// Tell the supervisor to accept the WebSocket handshake. The
				// supervisor will keep the socket and deliver inbound frames
				// via ws:message / ws:close messages (see handleMessage below).
				sendMessage({
					type: "ws:upgrade",
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					requestID: message.requestID,
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					connectionID: upgradeConn.id,
					setCookieHeaders,
				});
				// websocketopen waits for the supervisor's ws:open, sent once
				// the socket is live (see handleMessage below).
				return;
			}

			// Use arrayBuffer for zero-copy transfer
			const body = await response!.arrayBuffer();

			// Ensure Content-Type is preserved
			// Headers iteration yields each Set-Cookie value as its own entry
			const headers = [...response!.headers];
			if (!response!.headers.has("content-type")) {
				headers.push(["content-type", "text/plain; charset=utf-8"]);
			}

			const responseMsg: WorkerResponseMessage = {
				type: "response",
				response: {
					status: response!.status,
					statusText: response!.statusText,
					headers,
					body,
				},
				// eslint-disable-next-line acrocase/acrocase -- wire field shared with packages/cache/src/postmessage.ts
				requestID: message.requestID,
			};

			// Transfer the ArrayBuffer (zero-copy)
			sendMessage(responseMsg, [body]);
		} catch (error) {
			// Answer the way direct mode does: an HTTPError keeps its status
			// (a 401 from a rejected upgrade stays a 401), anything else is a
			// 500, and errorToResponse logs it.
			try {
				const response = errorToResponse(error);
				const body = await response.arrayBuffer();
				const responseMsg: WorkerResponseMessage = {
					type: "response",
					response: {
						status: response.status,
						statusText: response.statusText,
						headers: [...response.headers],
						body,
					},
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					requestID: message.requestID,
				};
				sendMessage(responseMsg, [body]);
			} catch (sendError) {
				messageLogger.error(`[Worker-${workerId}] Request failed: {error}`, {
					error: sendError,
				});
				const errorMsg: WorkerErrorMessage = {
					type: "error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
					// eslint-disable-next-line acrocase/acrocase -- wire field read by ServiceWorkerPool
					requestID: message.requestID,
				};
				sendMessage(errorMsg);
			}
		}
	}

	/**
	 * Handle incoming messages from main thread
	 */
	function handleMessage(event: MessageEvent): void {
		const message = event.data;

		// Forward cache responses directly to PostMessageCache handler
		if (message?.type === "cache:response" || message?.type === "cache:error") {
			messageLogger.debug(`[Worker-${workerId}] Forwarding cache message`, {
				type: message.type,
				// eslint-disable-next-line acrocase/acrocase -- wire field shared with packages/cache/src/postmessage.ts
				requestID: message.requestID,
			});
			handleCacheResponse(message);
			return;
		}

		// Handle request messages
		if (message?.type === "request") {
			handleFetchRequest(message as WorkerRequestMessage).catch((error) => {
				messageLogger.error(`[Worker-${workerId}] Unhandled error: {error}`, {
					error,
				});
			});
			return;
		}

		// Handle broadcast relay messages from supervisor
		if (message?.type === "broadcast:deliver") {
			deliverBroadcastMessage(message.channel, message.data);
			return;
		}

		// Handle inbound WebSocket frame arriving from the supervisor's
		// physical socket. Dispatch through this worker's Shovel runtime.
		// The supervisor's socket for an accepted connection is live: the
		// connection's first event. It arrives before any ws:message for it.
		if (message?.type === "ws:open") {
			const id = message.connectionID as string;
			const conn = wsConnections.get(id);
			if (!conn || wsOpened.has(id)) return;
			wsOpened.add(id);
			wsDispatch.enqueue(id, () => dispatchWebSocketOpen(registration, conn));
			return;
		}

		if (message?.type === "ws:message") {
			const conn = wsConnections.get(message.connectionID);
			if (!conn || !wsOpened.has(message.connectionID)) return;
			wsDispatch.enqueueMessage(registration, conn, message.data);
			return;
		}

		// Handle close of an inbound WebSocket from the supervisor. We run
		// the close dispatch through the ordered queue, then drop the
		// connection from our local registry.
		if (message?.type === "ws:close") {
			const id = message.connectionID as string;
			const conn = wsConnections.get(id);
			if (!conn) return;
			if (!wsOpened.has(id)) {
				// The socket never opened, so no event was dispatched for it
				// and none is now.
				wsConnections.delete(id);
				conn._releaseSubscriptions();
				return;
			}
			wsDispatch.enqueue(id, async () => {
				try {
					await dispatchWebSocketClose(
						registration,
						conn,
						message.code,
						message.reason,
						message.wasClean,
					);
				} finally {
					wsConnections.delete(id);
					wsOpened.delete(id);
					wsDispatch.release(id);
				}
			});
			return;
		}

		// Handle shutdown message - close all resources before termination
		if (message?.type === "shutdown") {
			messageLogger.debug(`[Worker-${workerId}] Received shutdown signal`);
			(async () => {
				try {
					// Drain in-flight websocket dispatch chains FIRST: the
					// supervisor's ws:close messages may only just have been
					// enqueued, and a websocketclose handler writing to a
					// database must complete before closeAll() pulls the
					// connection out from under it.
					// Bounded: the supervisor stops waiting for shutdown-complete
					// after 5s anyway.
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						wsDispatch.drain(),
						new Promise((resolve) => {
							timer = setTimeout(resolve, 2000);
						}),
					]);
					clearTimeout(timer);
					// Also drain async websocket handler work (db writes, etc.)
					// that resolves after the dispatch chain settles.
					await drainWebSocketMessageWork(2000);
					// Close all databases
					if (databases) {
						await databases.closeAll();
						messageLogger.debug(`[Worker-${workerId}] Databases closed`);
					}
					// Signal that shutdown is complete
					sendMessage({type: "shutdown-complete"});
					messageLogger.debug(`[Worker-${workerId}] Shutdown complete`);
				} catch (error) {
					messageLogger.error(`[Worker-${workerId}] Shutdown error: {error}`, {
						error,
					});
					// Still signal completion so main thread doesn't hang
					sendMessage({type: "shutdown-complete"});
				}
			})();
			return;
		}

		// Log unknown message types
		if (message?.type) {
			messageLogger.debug(`[Worker-${workerId}] Unknown message type`, {
				type: message.type,
			});
		}
	}

	// Set up message handling via addEventListener
	// ServiceWorkerGlobals delegates non-ServiceWorker events (like "message") to the native handler
	self.addEventListener("message", handleMessage);

	// Set up broadcast relay (posts go to supervisor for fan-out to other workers)
	setBroadcastChannelRelay((channelName, data) => {
		sendMessage({type: "broadcast:post", channel: channelName, data});
	});

	// Signal that the worker is ready
	sendMessage({type: "ready"});
	messageLogger.debug(`[Worker-${workerId}] Message loop started`);
}

// ============================================================================
// Logging Configuration
// ============================================================================

/** Log level for filtering */
export type LogLevel = "debug" | "info" | "warning" | "error";

/** Sink configuration */
export interface SinkConfig {
	/** Reified implementation (factory function from build-time code generation) */
	impl?: (...args: any[]) => unknown;

	/** Additional options passed to the factory (path, maxSize, etc.) */
	[key: string]: unknown;
}

/** Logger configuration - matches LogTape's logger config structure */
export interface LoggerConfig {
	/** Category as string or array for hierarchy. e.g. "myapp" or ["myapp", "db"] */
	category: string | string[];

	/** Log level for this category. Inherits from parent if not specified. */
	level?: LogLevel;

	/** Sink names to add. Inherits from parent by default. */
	sinks?: string[];

	/** Set to "override" to replace parent sinks instead of inherit */
	parentSinks?: "override";
}

export interface LoggingConfig {
	/** Named sinks. "console" is always available implicitly. */
	sinks?: Record<string, SinkConfig>;

	/** Logger configurations. Shovel provides defaults for ["shovel", ...] and ["app", ...] categories. */
	loggers?: LoggerConfig[];
}

/** Processed logging config with all defaults applied */
export interface ProcessedLoggingConfig {
	sinks: Record<string, SinkConfig>;
	loggers: LoggerConfig[];
}

// ============================================================================
// Logging Implementation
// ============================================================================

/** Default loggers - provides logging for framework and app categories */
const SHOVEL_DEFAULT_LOGGERS: LoggerConfig[] = [
	{category: ["shovel"], level: "info", sinks: ["console"]},
	{category: ["app"], level: "info", sinks: ["console"]},
	{category: ["logtape", "meta"], level: "warning", sinks: ["console"]},
];

/**
 * Create a sink from config.
 *
 * Note: File paths in sinkOptions should already be absolute.
 * The CLI/build process is responsible for resolving relative paths.
 */
async function createSink(config: SinkConfig): Promise<any> {
	const {
		impl,
		path, // Extract path for file-based sinks
		...sinkOptions
	} = config;

	if (!impl) {
		throw new Error(
			"Sink has no impl. Ensure the sink module is configured in shovel.json.",
		);
	}

	// File-based sinks (getFileSink, getRotatingFileSink) expect (path, options)
	// Other sinks (getConsoleSink, getOpenTelemetrySink, etc.) expect (options) or no args
	if (path !== undefined) {
		return impl(path, sinkOptions);
	} else if (Object.keys(sinkOptions).length > 0) {
		return impl(sinkOptions);
	} else {
		return impl();
	}
}

/**
 * Normalize category to array format
 */
function normalizeCategory(category: string | string[]): string[] {
	return typeof category === "string" ? [category] : category;
}

/**
 * Configure LogTape logging based on Shovel config.
 * Call this in both main thread and workers.
 *
 * Uses LogTape-aligned config structure:
 * - Named sinks (console is implicit)
 * - Loggers array with category hierarchy support
 * - Shovel provides default loggers for ["shovel", ...] categories
 *
 * @param loggingConfig - The logging configuration
 */
export async function configureLogging(
	loggingConfig: LoggingConfig,
): Promise<void> {
	const userSinks = loggingConfig.sinks || {};
	const userLoggers = loggingConfig.loggers || [];

	// Create sink instances
	// Console sink is always available implicitly - use statically imported factory
	const sinks: Record<string, any> = {console: getConsoleSink()};

	// Add user-defined sinks
	for (const [name, config] of Object.entries(userSinks)) {
		sinks[name] = await createSink(config);
	}

	// Merge Shovel default loggers with user loggers
	// User loggers can override Shovel defaults by specifying same category
	const userCategoryKeys = new Set(
		userLoggers.map((l) => JSON.stringify(normalizeCategory(l.category))),
	);

	const mergedLoggers: LoggerConfig[] = [
		// Shovel defaults (unless overridden by user)
		...SHOVEL_DEFAULT_LOGGERS.filter((l) =>
			!userCategoryKeys.has(JSON.stringify(normalizeCategory(l.category)))),
		// User loggers
		...userLoggers,
	];

	// Convert to LogTape format
	const loggers = mergedLoggers.map((loggerConfig) => {
		const result: {
			category: string[];
			lowestLevel?: LogTapeLevel;
			sinks?: string[];
			parentSinks?: "override";
		} = {category: normalizeCategory(loggerConfig.category)};

		if (loggerConfig.level) {
			result.lowestLevel = loggerConfig.level as LogTapeLevel;
		}
		// Default to console sink if no sinks specified
		// This ensures user loggers that override defaults still output somewhere
		result.sinks = loggerConfig.sinks ?? ["console"];
		if (loggerConfig.parentSinks) {
			result.parentSinks = loggerConfig.parentSinks;
		}

		return result;
	});

	await configure({reset: true, sinks, loggers});
}

// ============================================================================
// Re-exports: Communication APIs
// ============================================================================

export {
	ShovelBroadcastChannel,
	setBroadcastChannelRelay,
	deliverBroadcastMessage,
	setBroadcastChannelBackend,
	hasBroadcastChannelBackend,
} from "./internal/broadcast-channel.js";
export type {BroadcastChannelBackend} from "./internal/broadcast-channel-backend.js";
