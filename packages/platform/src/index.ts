/* eslint-disable @typescript-eslint/triple-slash-reference -- ambient declarations, not modules */
/// <reference path="./globals.d.ts" />
/// <reference path="./shovel-config.d.ts" />
/* eslint-enable @typescript-eslint/triple-slash-reference */
/* eslint-disable acrocase/acrocase -- requestID and connectionID are message fields shared with @b9g/cache and the platform adapters */

/**
 * @b9g/platform - Platform interface for ServiceWorker entrypoint loading
 *
 * Platform = "ServiceWorker entrypoint loader for JavaScript runtimes"
 * Core responsibility: Take a ServiceWorker-style app file and make it run in this environment.
 *
 * This module contains:
 * - Platform interface and base classes
 * - ServiceWorkerPool for multi-worker execution
 */

import {getLogger} from "@logtape/logtape";

import {CustomLoggerStorage, type LoggerStorage} from "./runtime.js";

// Re-export config validation utilities
export {validateConfig, ConfigValidationError} from "./config.js";

// Runtime global declarations for platform detection
declare const Deno: any;
declare const window: any;

const logger = getLogger(["shovel", "platform"]);

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * Server options for platform implementations
 */
export interface ServerOptions {
	/** Port to listen on */
	port?: number;

	/** Host to bind to */
	host?: string;

	/** Enable SO_REUSEPORT for multi-worker deployments (Bun only) */
	reusePort?: boolean;
}

/**
 * Request handler function (Web Fetch API compatible)
 */
export type Handler = (
	request: Request,
	context?: any,
) => Promise<Response> | Response;

/**
 * Server instance returned by platform.createServer()
 */
export interface Server {
	/** Start listening for requests */
	listen(): Promise<void>;

	/** Stop the server */
	close(): Promise<void>;

	/** Get server address information */
	address(): {port: number; host: string};

	/** Get server URL */
	readonly url: string;

	/** Whether server is ready to accept requests */
	readonly ready: boolean;
}

/**
 * ServiceWorker entrypoint options
 */
export interface ServiceWorkerOptions {
	/** Additional context to provide */
	context?: any;

	/** Number of worker threads (Node/Bun only) */
	workerCount?: number;

	/** Enable hot reload (dev mode) - forces worker mode for reliable reloading */
	hotReload?: boolean;
}

/**
 * ServiceWorker instance returned by platform
 */
export interface ServiceWorkerInstance {
	/** The ServiceWorker runtime */
	runtime: any; // WorkerPool or ServiceWorkerRegistration
	/** Handle HTTP request */
	handleRequest(request: Request): Promise<Response>;

	/** Install the ServiceWorker */
	install(): Promise<void>;

	/** Activate the ServiceWorker */
	activate(): Promise<void>;

	/** Check if ready to handle requests */
	readonly ready: boolean;

	/** Dispose of resources */
	dispose(): Promise<void>;
}

/**
 * Entry points returned by getEntryPoints().
 * Each key is the output filename (without .js), value is the code.
 *
 * Examples:
 * - Cloudflare: { "worker": "<code>" } - single worker file
 * - Node/Bun: { "index": "<supervisor>", "worker": "<worker>" } - two files
 */
export type EntryPoints = Record<string, string>;

/** @deprecated Use EntryPoints instead */
export type ProductionEntryPoints = EntryPoints;

/**
 * ESBuild configuration subset that platforms can customize
 */
export interface PlatformESBuildConfig {
	/** Target platform: "node" or "browser" */
	platform?: "node" | "browser" | "neutral";

	/** Export conditions for package.json resolution */
	conditions?: string[];

	/** External modules to exclude from bundle */
	external?: string[];

	/** Compile-time defines */
	define?: Record<string, string>;
}

/**
 * Default resource configuration for a named resource (cache, directory, etc.)
 * Used by platforms to define built-in defaults that get merged with user config.
 */
export interface ResourceDefault {
	/** Module path to import (e.g., "@b9g/cache/memory") */
	module: string;

	/** Named export to use (defaults to "default") */
	export?: string;

	/** Additional options (e.g., path for directories) */
	[key: string]: unknown;
}

/**
 * Platform-specific defaults for config generation.
 * These are merged with user config at build time to provide
 * sensible defaults for each platform.
 */
export interface PlatformDefaults {
	/** Default directory configurations (server, public, tmp, etc.) */
	directories?: Record<string, ResourceDefault>;

	/** Default cache configuration (e.g., memory cache) */
	caches?: Record<string, ResourceDefault>;

	/** Default IndexedDB configuration */
	indexedDB?: ResourceDefault;
}

/**
 * Extended ServiceWorkerContainer with internal methods for hot reload
 */
export interface ShovelServiceWorkerContainer extends ServiceWorkerContainer {
	/** Internal: Get the worker pool for request handling */
	readonly pool?: {handleRequest(request: Request): Promise<Response>};

	/** Internal: Terminate all workers */
	terminate(): Promise<void>;

	/** Internal: Reload workers (for hot reload) */
	reloadWorkers(entrypoint: string): Promise<void>;
}

// ============================================================================
// Platform Detection
// ============================================================================

/**
 * Detect the current JavaScript runtime
 */
export function detectRuntime(): "bun" | "deno" | "node" {
	if (typeof Bun !== "undefined" || process.versions?.bun) {
		return "bun";
	}

	if (typeof Deno !== "undefined") {
		return "deno";
	}

	// Default to Node.js
	return "node";
}

/**
 * Detect deployment platform from environment
 *
 * Supports:
 * - Cloudflare Workers
 *
 * Future platforms (Lambda, Vercel, Netlify, Deno) will be added post-launch
 */
export function detectDeploymentPlatform(): string | null {
	// Explicitly check we're NOT in Node.js/Bun first
	// (Node now has fetch/caches globals, so can't rely on them alone)
	if (
		typeof process !== "undefined" &&
		(process.versions?.node || process.versions?.bun)
	) {
		return null; // Running in Node.js or Bun, not a deployment platform
	}

	// Cloudflare Workers - has web APIs but no process global
	if (
		typeof caches !== "undefined" &&
		typeof addEventListener !== "undefined" &&
		typeof fetch !== "undefined" &&
		// Ensure we're not in a browser
		typeof window === "undefined"
	) {
		return "cloudflare";
	}

	return null;
}

/**
 * Detect platform for development based on current runtime
 */
export function detectDevelopmentPlatform(): string {
	const runtime = detectRuntime();

	switch (runtime) {
		case "bun":
			return "bun";
		case "deno":
			return "deno";
		case "node":
		default:
			return "node";
	}
}

/**
 * Resolve platform name from options, config, or auto-detect
 *
 * Priority:
 * 1. Explicit --platform or --target CLI flag
 * 2. shovel.json or package.json "shovel.platform" field
 * 3. Deployment platform detection (production environments)
 * 4. Development platform detection (local runtime)
 */
export function resolvePlatform(
	options: {platform?: string; target?: string; config?: {platform?: string}},
): string {
	// Explicit CLI platform takes precedence
	if (options.platform) {
		return options.platform;
	}

	// Target for build/deploy scenarios
	if (options.target) {
		return options.target;
	}

	// Config file platform (shovel.json or package.json)
	if (options.config?.platform) {
		return options.config.platform;
	}

	// Try to detect deployment platform (Lambda, Vercel, etc.)
	const deploymentPlatform = detectDeploymentPlatform();
	if (deploymentPlatform) {
		return deploymentPlatform;
	}

	// Fallback to development platform (bun, node, deno)
	return detectDevelopmentPlatform();
}

/**
 * Merge platform defaults with user config
 *
 * Deep merges each entry so user can override specific options without
 * losing the platform's default implementation class.
 *
 * @param defaults - Platform's runtime defaults (with actual class refs)
 * @param userConfig - User's config from shovel.json (may be partial)
 * @returns Merged config with all entries
 */
export function mergeConfigWithDefaults(
	defaults: Record<string, Record<string, unknown>>,
	userConfig: Record<string, Record<string, unknown>> | undefined,
): Record<string, Record<string, unknown>> {
	const user = userConfig ?? {};
	const allNames = new Set([...Object.keys(defaults), ...Object.keys(user)]);
	const merged: Record<string, Record<string, unknown>> = {};
	for (const name of allNames) {
		merged[name] = {...defaults[name], ...user[name]};
	}
	return merged;
}

// ============================================================================
// ServiceWorkerPool - Multi-worker ServiceWorker execution
// ============================================================================

/**
 * Worker pool options
 */
export interface WorkerPoolOptions {
	/** Number of workers in the pool (default: 1) */
	workerCount?: number;

	/** Request timeout in milliseconds (default: 30000) */
	requestTimeout?: number;

	/** Working directory for file resolution */
	cwd?: string;

	/** Custom worker factory (if not provided, uses createWebWorker) */
	createWorker?: (entrypoint: string) => Worker | Promise<Worker>;

	/**
	 * Called when every worker has died and replacements keep failing to start.
	 * The pool has stopped trying by then, until reloadWorkers() is called.
	 */
	onFailure?: (error: Error) => void;
}

/** A worker that ran this long, in milliseconds, is replaced without a delay. */
const STABLE_UPTIME = 10_000;

/** Longest wait before a worker is replaced, in milliseconds. */
const MAX_RESTART_DELAY = 5000;

/** Failed starts in a row before a pool with no workers left gives up. */
const MAX_START_ATTEMPTS = 5;

interface WorkerMessage {
	type: string;
	[key: string]: any;
}

interface WorkerRequest extends WorkerMessage {
	type: "request";
	request: {
		url: string;
		method: string;
		headers: Record<string, string>;
		body?: ArrayBuffer | null; // Zero-copy transfer to worker
	};
	requestID: number;
}

interface WorkerResponse extends WorkerMessage {
	type: "response";
	response: {
		status: number;
		statusText: string;
		headers: Array<[string, string]>; // Entries, so repeated Set-Cookie survives
		body: ArrayBuffer; // Zero-copy transfer from worker
	};
	requestID: number;
}

interface WorkerErrorMessage extends WorkerMessage {
	type: "error";
	error: string;
	stack?: string;
	requestID?: number;
}

/**
 * Worker → supervisor: "the fetch handler called upgradeWebSocket() for this
 * request — don't wait for an HTTP response, complete the WebSocket handshake
 * instead." The supervisor keeps the connectionID and owns the outbound relay.
 */
interface WorkerUpgradeMessage extends WorkerMessage {
	type: "ws:upgrade";
	requestID: number;
	connectionID: string;

	/** Set-Cookie values from the worker's event.cookieStore. */
	setCookieHeaders?: string[];
}

/** Worker → supervisor: forward a frame on an accepted connection. */
interface WorkerWSSendMessage extends WorkerMessage {
	type: "ws:send";
	connectionID: string;
	data: string | ArrayBuffer;
}

/** Worker → supervisor: close an accepted connection. */
interface WorkerWSCloseMessage extends WorkerMessage {
	type: "ws:close";
	connectionID: string;
	code?: number;
	reason?: string;
}

/**
 * Callbacks the platform adapter registers so the pool can direct outbound
 * WS frames to the physical socket. Direction is worker → wire.
 */
export interface WebSocketPoolHandlers {
	/** Send `data` on the real socket for `connectionID`. */
	sendFrame: (connectionID: string, data: string | ArrayBuffer) => void;

	/** Close the real socket for `connectionID`. */
	closeConnection: (
		connectionID: string,
		code?: number,
		reason?: string,
	) => void;
}

/**
 * Discriminated result from {@link ServiceWorkerPool.handleRequest}: either
 * a normal HTTP response or a signal that the handler upgraded the request
 * to a WebSocket. The platform adapter completes the handshake and then
 * forwards frames using {@link ServiceWorkerPool.sendWebSocketMessage} /
 * {@link ServiceWorkerPool.sendWebSocketClose}.
 */
export interface WebSocketUpgradeResult {
	upgrade: true;
	connectionID: string;

	/**
	 * Set-Cookie header values the user fetch handler added via
	 * `event.cookieStore` during the upgrade. Adapters apply these onto the
	 * 101 handshake so cookie-on-handshake auth flows behave the same as
	 * cookie-on-Response flows.
	 */
	setCookieHeaders?: string[];
}

/**
 * Create a web-standard Worker with targeted Node.js fallback
 */
async function createWebWorker(workerScript: string): Promise<Worker> {
	// Try native Web Worker API first (works in Bun, Deno, browsers)
	if (typeof Worker !== "undefined") {
		return new Worker(workerScript, {type: "module"} as WorkerOptions);
	}

	// Only try shim for Node.js (which lacks native Worker support)
	const isNodeJs = typeof process !== "undefined" && process.versions?.node;

	if (isNodeJs) {
		// Try to dynamically import our own Node.js shim
		try {
			const {Worker: NodeWebWorker} = await import("@b9g/node-webworker");
			logger.info("Using @b9g/node-webworker shim for Node.js", {});
			// Our Node.js shim doesn't implement all Web Worker properties, but has the core functionality
			return new NodeWebWorker(workerScript, {
				type: "module",
			}) as unknown as Worker;
		} catch (shimError) {
			logger.error(
				"MISSING WEB STANDARD: Node.js lacks native Web Worker support",
				{
					canonicalIssue: "https://github.com/nodejs/node/issues/43583",
					message:
						"This is a basic web standard from 2009 - help push for implementation!",
				},
			);

			throw new Error(
				`❌ Web Worker not available on Node.js

🔗 Node.js doesn't implement the Web Worker standard yet.
   CANONICAL ISSUE: https://github.com/nodejs/node/issues/43583

🗳️  Please 👍 react and comment to show demand for this basic web standard!

💡 Immediate workaround:
   npm install @b9g/node-webworker

   This installs our minimal, reliable Web Worker shim for Node.js.

📚 Learn more: https://developer.mozilla.org/en-US/docs/Web/API/Worker`,
			);
		}
	}

	// For other runtimes, fail with generic message
	const runtime = typeof Bun !== "undefined"
		? "Bun"
		: typeof Deno !== "undefined" ? "Deno" : "Unknown";

	throw new Error(
		`❌ Web Worker not available on ${runtime}

This runtime should support Web Workers but the API is not available.
Please check your runtime version and configuration.

📚 Web Worker standard: https://developer.mozilla.org/en-US/docs/Web/API/Worker`,
	);
}

const kWorkers = Symbol("workers");
const kCurrentWorker = Symbol("currentWorker");
const kRequestId = Symbol("requestId");
const kPendingRequests = Symbol("pendingRequests");
const kPendingWorkerReady = Symbol("pendingWorkerReady");
const kWsConnectionOwners = Symbol("wsConnectionOwners");
const kWsHandlers = Symbol("wsHandlers");
const kOptions = Symbol("options");
const kAppEntrypoint = Symbol("appEntrypoint");
const kCacheStorage = Symbol("cacheStorage");
const kWorkerAvailableWaiters = Symbol("workerAvailableWaiters");
const kGeneration = Symbol("generation");
const kStartTimes = Symbol("startTimes");
const kRetired = Symbol("retired");
const kExited = Symbol("exited");
const kFailureCount = Symbol("failureCount");
const kFailure = Symbol("failure");

export interface ServiceWorkerPool {
	[kWorkers]: Worker[];
	[kCurrentWorker]: number;
	[kRequestId]: number;
	[kPendingRequests]: Map<
		number,
		{
			worker: Worker;
			resolve: (result: Response | WebSocketUpgradeResult) => void;
			reject: (error: Error) => void;
			timeoutId?: ReturnType<typeof setTimeout>;
		}
	>;
	[kPendingWorkerReady]: Map<
		Worker,
		{resolve: () => void; reject: (e: Error) => void}
	>;

	/** connectionID → worker that owns the runtime Connection object. */
	[kWsConnectionOwners]: Map<string, Worker>;
	[kWsHandlers]: WebSocketPoolHandlers | null;
	[kOptions]: Required<Omit<
		WorkerPoolOptions,
		"cwd" | "createWorker" | "onFailure"
	>> & Pick<WorkerPoolOptions, "cwd" | "createWorker" | "onFailure">;
	[kAppEntrypoint]: string;
	[kCacheStorage]?: CacheStorage &
		{handleMessage?: (worker: Worker, message: any) => Promise<void>};
	// Waiters for when workers become available (used during reload)
	[kWorkerAvailableWaiters]: Array<{
		resolve: () => void;
		reject: (error: Error) => void;
	}>;

	/** Changes on reload and terminate, so that older workers don't join. */
	[kGeneration]: number;

	/** When each worker became ready. */
	[kStartTimes]: WeakMap<Worker, number>;

	/** Workers whose exit is expected, and which are not replaced. */
	[kRetired]: WeakSet<Worker>;
	[kExited]: WeakSet<Worker>;

	/** Exits and failed starts since a worker last ran for STABLE_UPTIME. */
	[kFailureCount]: number;

	/** Why the pool gave up on starting workers. */
	[kFailure]: Error | null;
}

/**
 * ServiceWorkerPool - manages a pool of ServiceWorker instances
 *
 * With the unified build model, workers are self-contained bundles that:
 * 1. Initialize their own runtime (via initWorkerRuntime)
 * 2. Import user code
 * 3. Run lifecycle events
 * 4. Start message loop (via startWorkerMessageLoop)
 *
 * Hot reload is achieved by terminating old workers and creating new ones
 * with the new bundle path.
 *
 * A worker that dies is replaced. The requests it was handling fail, and its
 * WebSockets are closed.
 */
export class ServiceWorkerPool {
	constructor(
		// eslint-disable-next-line @typescript-eslint/default-param-last -- public constructor signature; positional args relied on by platform-node, platform-bun, and tests
		options: WorkerPoolOptions = {},
		appEntrypoint: string,
		cacheStorage?: CacheStorage,
	) {
		this[kWorkers] = [];
		this[kCurrentWorker] = 0;
		this[kRequestId] = 0;
		this[kPendingRequests] = new Map();
		this[kPendingWorkerReady] = new Map();
		this[kWorkerAvailableWaiters] = [];
		this[kAppEntrypoint] = appEntrypoint;
		this[kCacheStorage] = cacheStorage;
		this[kWsConnectionOwners] = new Map();
		this[kWsHandlers] = null;
		this[kGeneration] = 0;
		this[kStartTimes] = new WeakMap();
		this[kRetired] = new WeakSet();
		this[kExited] = new WeakSet();
		this[kFailureCount] = 0;
		this[kFailure] = null;
		this[kOptions] = {workerCount: 1, requestTimeout: 30000, ...options};
	}

	/**
	 * Get the number of active workers
	 */
	get workerCount(): number {
		return this[kWorkers].length;
	}

	/**
	 * Check if the pool is ready to handle requests
	 */
	get ready(): boolean {
		return this[kWorkers].length > 0;
	}

	/** Register platform-level callbacks for inbound frame/close delivery. */
	setWebSocketHandlers(handlers: WebSocketPoolHandlers): void {
		this[kWsHandlers] = handlers;
	}

	/**
	 * Tell the owning worker that the socket for an accepted connection is
	 * live, so it dispatches `websocketopen`. Adapters call this once the
	 * handshake completes, before forwarding any frame. A connection whose
	 * handshake never completes gets only `sendWebSocketClose`, and the worker
	 * drops it without dispatching any event.
	 */
	sendWebSocketOpen(connectionID: string): void {
		const owner = this[kWsConnectionOwners].get(connectionID);
		if (!owner) return;
		owner.postMessage({type: "ws:open", connectionID});
	}

	/** Route an inbound WS frame from the platform socket to the owning worker. */
	sendWebSocketMessage(connectionID: string, data: string | ArrayBuffer): void {
		const owner = this[kWsConnectionOwners].get(connectionID);
		if (!owner) return;
		owner.postMessage({type: "ws:message", connectionID, data});
	}

	/** Route a close event from the platform socket to the owning worker. */
	sendWebSocketClose(
		connectionID: string,
		code: number,
		reason: string,
		wasClean: boolean,
	): void {
		const owner = this[kWsConnectionOwners].get(connectionID);
		if (!owner) return;
		owner.postMessage({type: "ws:close", connectionID, code, reason, wasClean});
		this[kWsConnectionOwners].delete(connectionID);
	}

	/**
	 * Initialize workers (must be called after construction)
	 */
	async init(): Promise<void> {
		const promises: Array<Promise<Worker | null>> = [];
		for (let i = 0; i < this[kOptions].workerCount; i++) {
			promises.push(createPoolWorker(this, this[kAppEntrypoint]));
		}
		await Promise.all(promises);
	}

	/**
	 * Handle HTTP request using round-robin worker selection
	 */
	async handleRequest(request: Request): Promise<Response> {
		const result = await dispatchToWorker(this, request);
		if (result instanceof Response) return result;
		// A request that upgrades through a non-upgrade path (e.g. an Upgrade
		// header without Connection: Upgrade, which Node routes to the plain
		// request listener) has already registered the connection in the
		// worker and the owner map. Tear both down before failing — otherwise
		// the phantom id keeps its BC subscriptions and buffers relayed
		// frames forever.
		this.sendWebSocketClose(
			result.connectionID,
			1002,
			"upgrade not supported on this path",
			false,
		);
		throw new Error(
			"handleRequest received a WebSocket upgrade; use handleUpgradeRequest for upgrade-capable paths",
		);
	}

	/**
	 * Handle a request that may upgrade to a WebSocket. Returns either a
	 * standard `Response` (normal HTTP) or a `WebSocketUpgradeResult`
	 * signaling that the worker accepted an upgrade.
	 */
	async handleUpgradeRequest(
		request: Request,
	): Promise<Response | WebSocketUpgradeResult> {
		return dispatchToWorker(this, request);
	}

	/**
	 * Reload workers with new entrypoint (hot reload)
	 *
	 * With unified builds, hot reload means:
	 * 1. Gracefully shutdown existing workers (close databases, etc.)
	 * 2. Terminate workers after resources are closed
	 * 3. Create new workers with the new bundle
	 */
	async reloadWorkers(entrypoint: string): Promise<void> {
		logger.debug("Reloading workers", {entrypoint});

		// Update stored entrypoint
		this[kAppEntrypoint] = entrypoint;
		retireWorkers(this);
		this[kFailureCount] = 0;
		this[kFailure] = null;

		// Close any pooled WebSockets before tearing workers down. The
		// physical socket lives in the supervisor; if we don't close it,
		// the client would keep sending frames to a terminated worker.
		closePooledWebSockets(this, 1012, "Server reloading");
		await drainClosedWebSockets(this);

		// Gracefully shutdown existing workers - close resources before terminating
		const shutdownPromises = this[kWorkers].map((worker) =>
			gracefulShutdown(worker),
		);
		await Promise.allSettled(shutdownPromises);

		// Now terminate the workers
		const terminatePromises =
			this[kWorkers].map((worker) => worker.terminate());
		await Promise.allSettled(terminatePromises);
		for (const worker of [...this[kWorkers]]) {
			releaseWorker(this, worker, new Error("Worker stopped"));
		}
		this[kCurrentWorker] = 0; // Reset round-robin index

		// Create new workers with new bundle
		try {
			const createPromises: Array<Promise<Worker | null>> = [];
			for (let i = 0; i < this[kOptions].workerCount; i++) {
				createPromises.push(createPoolWorker(this, entrypoint));
			}
			await Promise.all(createPromises);
			logger.info("Reloaded {count} workers", {
				count: this[kOptions].workerCount,
			});
		} catch (error) {
			// If worker creation fails, reject any pending request waiters
			const waiters = this[kWorkerAvailableWaiters];
			this[kWorkerAvailableWaiters] = [];
			const reloadError = error instanceof Error
				? error
				: new Error("Worker creation failed during reload");
			for (const waiter of waiters) {
				waiter.reject(reloadError);
			}
			throw error;
		}
	}

	/**
	 * Graceful shutdown of all workers
	 */
	async terminate(): Promise<void> {
		retireWorkers(this);

		// Close any pooled WebSockets before shutting workers down so clients
		// get a clean close frame instead of a silent drop when the server exits.
		closePooledWebSockets(this, 1001, "Server shutting down");
		await drainClosedWebSockets(this);

		// Gracefully shutdown workers first (close databases, etc.)
		const shutdownPromises = this[kWorkers].map((worker) =>
			gracefulShutdown(worker),
		);
		await Promise.allSettled(shutdownPromises);

		// Now terminate
		const terminatePromises =
			this[kWorkers].map((worker) => worker.terminate());
		await Promise.allSettled(terminatePromises);
		for (const worker of [...this[kWorkers]]) {
			releaseWorker(this, worker, new Error("Worker stopped"));
		}
		this[kCurrentWorker] = 0; // Reset round-robin index
		this[kPendingRequests].clear();
		this[kPendingWorkerReady].clear();

		// Reject any pending request waiters
		const waiters = this[kWorkerAvailableWaiters];
		this[kWorkerAvailableWaiters] = [];
		const terminateError = new Error("Worker pool terminated");
		for (const waiter of waiters) {
			waiter.reject(terminateError);
		}
	}
}

/**
 * Wait (bounded) for the platform's close events to round-trip through
 * sendWebSocketClose after closePooledWebSockets. Without this, worker
 * termination races the close events: the owner map still points at
 * soon-to-be-dead workers, so websocketclose handlers never run in them.
 * Whatever remains after the deadline is swept so no entry outlives its
 * worker.
 */
async function drainClosedWebSockets(
	pool: ServiceWorkerPool,
	timeout = 1000,
): Promise<void> {
	// Without platform handlers there is no adapter to deliver close
	// events back — polling would burn the full timeout on every
	// reload/terminate. (Owner entries can exist without handlers: a
	// worker's ws:upgrade records ownership regardless.) Sweep directly.
	if (!pool[kWsHandlers]) {
		pool[kWsConnectionOwners].clear();
		return;
	}
	const deadline = Date.now() + timeout;
	while (pool[kWsConnectionOwners].size > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (pool[kWsConnectionOwners].size > 0) {
		logger.warn("Sweeping {count} WebSocket owner entries at shutdown", {
			count: pool[kWsConnectionOwners].size,
		});
		pool[kWsConnectionOwners].clear();
	}
}

/**
 * Close every pool-owned WebSocket connection; drainClosedWebSockets
 * clears the bookkeeping. Called before reload / terminate so clients see
 * a proper close frame instead of a socket wired to a worker that no
 * longer exists.
 */
function closePooledWebSockets(
	pool: ServiceWorkerPool,
	code: number,
	reason: string,
): void {
	if (!pool[kWsHandlers] || pool[kWsConnectionOwners].size === 0) return;
	// Ask the platform to close each pool-owned socket. The owner-map
	// entries stay in place — the platform delivers the actual close back
	// asynchronously through `sendWebSocketClose`, which is what removes
	// the entry and forwards `websocketclose` to the owning worker.
	// Pre-clearing here would drop those events.
	for (const id of [...pool[kWsConnectionOwners].keys()]) {
		try {
			pool[kWsHandlers].closeConnection(id, code, reason);
		} catch (err) {
			logger.warn("Failed to close pooled WebSocket {id}: {error}", {
				id,
				error: err,
			});
		}
	}
}

/** Expect the current workers to exit, and stop starting others. */
function retireWorkers(pool: ServiceWorkerPool): void {
	pool[kGeneration]++;
	for (const worker of pool[kWorkers]) pool[kRetired].add(worker);
	// Those still starting stop here: createPoolWorker() sees the generation
	for (const {resolve} of [...pool[kPendingWorkerReady].values()]) resolve();
}

/** Forget a worker that is gone, and end what it was in the middle of. */
function releaseWorker(
	pool: ServiceWorkerPool,
	worker: Worker,
	error: Error,
): void {
	pool[kWorkers] = pool[kWorkers].filter((other) => other !== worker);
	for (const [id, pending] of [...pool[kPendingRequests]]) {
		if (pending.worker !== worker) continue;
		pool[kPendingRequests].delete(id);
		if (pending.timeoutId) clearTimeout(pending.timeoutId);
		pending.reject(error);
	}
	for (const [id, owner] of [...pool[kWsConnectionOwners]]) {
		if (owner !== worker) continue;
		// No websocketclose: the worker that would dispatch it is gone
		pool[kWsConnectionOwners].delete(id);
		try {
			pool[kWsHandlers]?.closeConnection(id, 1011, "Worker exited");
		} catch (err) {
			logger.warn("Failed to close pooled WebSocket {id}: {error}", {
				id,
				error: err,
			});
		}
	}
}

/** Handle a worker's thread ending, whether or not it was meant to. */
function handleWorkerExit(
	pool: ServiceWorkerPool,
	worker: Worker,
	code: number | undefined,
): void {
	if (pool[kExited].has(worker)) return;
	pool[kExited].add(worker);
	const pending = pool[kPendingWorkerReady].get(worker);
	if (pending) {
		pending.reject(
			new Error(`Worker exited with code ${code} before it was ready`),
		);
		return;
	}
	releaseWorker(pool, worker, new Error(`Worker exited with code ${code}`));
	if (pool[kRetired].has(worker)) return;

	const uptime = Date.now() - (pool[kStartTimes].get(worker) ?? Date.now());
	if (uptime >= STABLE_UPTIME) pool[kFailureCount] = 0;
	logger.error("Worker exited with code {code}, starting another", {code});
	replaceWorker(pool).catch((error) => {
		logger.error("Could not replace a worker: {error}", {error});
	});
}

/**
 * Start a worker in place of one that died. Waits longer each time workers die
 * or fail to start in quick succession, so that a broken app doesn't spin.
 */
async function replaceWorker(pool: ServiceWorkerPool): Promise<void> {
	const generation = pool[kGeneration];
	for (let attempt = 1; ; attempt++) {
		const failures = pool[kFailureCount]++;
		if (failures > 0) {
			const delay = Math.min(250 * 2 ** (failures - 1), MAX_RESTART_DELAY);
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
		if (pool[kGeneration] !== generation || pool[kFailure]) return;
		try {
			await createPoolWorker(pool, pool[kAppEntrypoint]);
			return;
		} catch (error) {
			if (pool[kGeneration] !== generation || pool[kFailure]) return;
			logger.error("Replacement worker failed to start: {error}", {error});
			if (attempt < MAX_START_ATTEMPTS || pool[kWorkers].length > 0) continue;
			const failure = new Error(
				`No workers left, and ${attempt} replacements in a row failed to start`,
				{cause: error},
			);
			logger.error("{error}", {error: failure});
			pool[kFailure] = failure;
			const waiters = pool[kWorkerAvailableWaiters];
			pool[kWorkerAvailableWaiters] = [];
			for (const waiter of waiters) waiter.reject(failure);
			pool[kOptions].onFailure?.(failure);
			return;
		}
	}
}

/**
 * Create a worker from the unified bundle
 * The bundle self-initializes and sends "ready" when done
 *
 * Returns null if the worker isn't needed any more, because the pool was
 * reloaded or terminated meanwhile, or if it exited as soon as it was ready.
 */
async function createPoolWorker(
	pool: ServiceWorkerPool,
	entrypoint: string,
): Promise<Worker | null> {
	const generation = pool[kGeneration];
	const worker = pool[kOptions].createWorker
		? await pool[kOptions].createWorker(entrypoint)
		: await createWebWorker(entrypoint);

	// Set up promise to wait for ready signal
	const readyPromise = new Promise<void>((resolve, reject) => {
		const timeoutId = setTimeout(() => {
			pool[kPendingWorkerReady].delete(worker);
			reject(
				new Error(
					`Worker failed to become ready within 30000ms (${entrypoint})`,
				),
			);
		}, 30000);

		pool[kPendingWorkerReady].set(worker, {
			resolve: () => {
				clearTimeout(timeoutId);
				resolve();
			},
			reject: (error: Error) => {
				clearTimeout(timeoutId);
				reject(error);
			},
		});
	});

	// Set up message handler
	worker.addEventListener("message", (event) => {
		handleWorkerMessage(pool, worker, event.data || event);
	});

	// Not a web standard, but Bun and @b9g/node-webworker both report the exit
	(worker as EventTarget).addEventListener("close", (event) => {
		handleWorkerExit(pool, worker, (event as Event & {code?: number}).code);
	});

	// Set up error handler
	worker.addEventListener("error", (event: any) => {
		const errorMessage =
			event.message || event.error?.message || "Unknown worker error";
		const error = new Error(`Worker error: ${errorMessage}`);
		logger.error("Worker error: {error}", {
			error: event.error || errorMessage,
			filename: event.filename,
			lineno: event.lineno,
			colno: event.colno,
		});

		// Reject pending ready promise if exists
		const pending = pool[kPendingWorkerReady].get(worker);
		if (pending) {
			pool[kPendingWorkerReady].delete(worker);
			pending.reject(error);
		}
	});

	logger.debug("Waiting for worker ready signal", {entrypoint});

	try {
		await readyPromise;
	} catch (error) {
		// It may still be running, if it only took too long
		pool[kRetired].add(worker);
		worker.terminate();
		throw error;
	} finally {
		pool[kPendingWorkerReady].delete(worker);
	}
	pool[kStartTimes].set(worker, Date.now());

	// Yield to event loop to ensure worker's message handler is fully active.
	// This works around a timing issue in Node.js worker_threads where the
	// worker may post "ready" before its event loop is ready to receive messages.
	await new Promise((resolve) => setTimeout(resolve, 0));

	if (pool[kGeneration] !== generation) {
		pool[kRetired].add(worker);
		worker.terminate();
		return null;
	}
	if (pool[kExited].has(worker)) return null;

	// Only add worker to the pool AFTER it's ready to handle requests
	// This prevents requests being dispatched to workers that haven't
	// finished initializing their ServiceWorker code
	pool[kWorkers].push(worker);
	logger.debug("Worker ready", {entrypoint});

	// Notify any waiters that a worker is now available
	const waiters = pool[kWorkerAvailableWaiters];
	pool[kWorkerAvailableWaiters] = [];
	for (const waiter of waiters) {
		waiter.resolve();
	}

	return worker;
}

function handleWorkerMessage(
	pool: ServiceWorkerPool,
	worker: Worker,
	message: WorkerMessage,
): void {
	logger.debug("Worker message received", {type: message.type});

	switch (message.type) {
		case "ready": {
			// Worker finished initialization, resolve the ready promise
			const pending = pool[kPendingWorkerReady].get(worker);
			// A worker that only runs the lifecycle exits by itself afterwards
			if (message.exiting) pool[kRetired].add(worker);
			if (pending) {
				pending.resolve();
			}
			logger.debug("ServiceWorker ready");
			break;
		}

		case "response":
			handleResponse(pool, message as WorkerResponse);
			break;

		case "error":
			handleError(pool, message as WorkerErrorMessage);
			break;

		case "ws:upgrade": {
			const m = message as WorkerUpgradeMessage;
			const pending = pool[kPendingRequests].get(m.requestID);
			if (!pending) {
				// The supervisor has already given up on this request
				// (timeout or worker-side error rejection), so there's no
				// physical socket to attach. Tell the worker to drop the
				// connection it just registered, and don't record an owner
				// — otherwise later ws:send / ws:close from this connection
				// would route against a phantom.
				worker.postMessage({
					type: "ws:close",
					connectionID: m.connectionID,
					code: 1011,
					reason: "Upgrade arrived after request timeout",
					wasClean: false,
				});
				break;
			}
			pool[kWsConnectionOwners].set(m.connectionID, worker);
			if (pending.timeoutId) clearTimeout(pending.timeoutId);
			pending.resolve({
				upgrade: true,
				connectionID: m.connectionID,
				setCookieHeaders: m.setCookieHeaders,
			});
			pool[kPendingRequests].delete(m.requestID);
			break;
		}

		case "ws:send": {
			const m = message as WorkerWSSendMessage;
			// A throw here would escape the worker's message listener and
			// could take the supervisor process down with it.
			try {
				pool[kWsHandlers]?.sendFrame(m.connectionID, m.data);
			} catch (err) {
				logger.error("Failed to send on WebSocket {id}: {error}", {
					id: m.connectionID,
					error: err,
				});
			}
			break;
		}

		case "ws:close": {
			const m = message as WorkerWSCloseMessage;
			// Worker is initiating a close. Platform adapter calls
			// ws.close() on the real socket; the real-socket close
			// eventually arrives and triggers sendWebSocketClose back
			// into the pool for owner cleanup.
			try {
				pool[kWsHandlers]?.closeConnection(m.connectionID, m.code, m.reason);
			} catch (err) {
				logger.error("Failed to close WebSocket {id}: {error}", {
					id: m.connectionID,
					error: err,
				});
			}
			break;
		}

		default:
			// Handle cache messages from PostMessageCache
			if (message.type?.startsWith("cache:")) {
				logger.debug("Cache message received", {type: message.type});
				if (pool[kCacheStorage]) {
					const storage = pool[kCacheStorage] as any;
					if (typeof storage.handleMessage === "function") {
						storage.handleMessage(worker, message).catch((err: Error) => {
							logger.error("Cache message handling failed: {error}", {
								error: err,
							});
						});
					}
				}
			} else if (message.type === "broadcast:post") {
				// Fan out to all OTHER workers
				for (const w of pool[kWorkers]) {
					if (w !== worker) {
						w.postMessage({
							type: "broadcast:deliver",
							channel: message.channel,
							data: message.data,
						});
					}
				}
			}
			break;
	}
}

function handleResponse(
	pool: ServiceWorkerPool,
	message: WorkerResponse,
): void {
	const pending = pool[kPendingRequests].get(message.requestID);
	if (pending) {
		if (pending.timeoutId) {
			clearTimeout(pending.timeoutId);
		}
		const response = new Response(message.response.body, {
			status: message.response.status,
			statusText: message.response.statusText,
			headers: message.response.headers,
		});
		pending.resolve(response);
		pool[kPendingRequests].delete(message.requestID);
	}
}

function handleError(
	pool: ServiceWorkerPool,
	message: WorkerErrorMessage,
): void {
	logger.error("Worker error message received: {error}", {
		error: message.error,
		stack: message.stack,
		requestID: message.requestID,
	});

	if (message.requestID) {
		const pending = pool[kPendingRequests].get(message.requestID);
		if (pending) {
			if (pending.timeoutId) {
				clearTimeout(pending.timeoutId);
			}
			pending.reject(new Error(message.error));
			pool[kPendingRequests].delete(message.requestID);
		}
	}
}

async function dispatchToWorker(
	pool: ServiceWorkerPool,
	request: Request,
): Promise<Response | WebSocketUpgradeResult> {
	// Wait for workers to be available (e.g., during reload)
	while (pool[kWorkers].length === 0) {
		if (pool[kFailure]) throw pool[kFailure];
		logger.debug("No workers available, waiting for worker to be ready");
		await new Promise<void>((resolve, reject) => {
			const waiter = {resolve, reject};
			pool[kWorkerAvailableWaiters].push(waiter);

			// Timeout if no worker becomes available
			const timeoutId = setTimeout(() => {
				const index = pool[kWorkerAvailableWaiters].indexOf(waiter);
				if (index !== -1) {
					pool[kWorkerAvailableWaiters].splice(index, 1);
					reject(new Error("Timeout waiting for worker to become available"));
				}
			}, pool[kOptions].requestTimeout);

			// Clear timeout if resolved/rejected normally
			const originalResolve = waiter.resolve;
			const originalReject = waiter.reject;
			waiter.resolve = () => {
				clearTimeout(timeoutId);
				originalResolve();
			};
			waiter.reject = (error: Error) => {
				clearTimeout(timeoutId);
				originalReject(error);
			};
		});
	}

	// Workers that died since the last request may have shortened the list
	pool[kCurrentWorker] %= pool[kWorkers].length;
	const worker = pool[kWorkers][pool[kCurrentWorker]];
	logger.debug("Dispatching to worker", {
		workerIndex: pool[kCurrentWorker] + 1,
		totalWorkers: pool[kWorkers].length,
	});
	pool[kCurrentWorker] = (pool[kCurrentWorker] + 1) % pool[kWorkers].length;

	const requestID = ++pool[kRequestId];

	return new Promise((resolve, reject) => {
		const timeoutId = setTimeout(() => {
			if (pool[kPendingRequests].has(requestID)) {
				pool[kPendingRequests].delete(requestID);
				reject(new Error("Request timeout"));
			}
		}, pool[kOptions].requestTimeout);

		pool[kPendingRequests].set(requestID, {worker, resolve, reject, timeoutId});
		sendRequest(worker, request, requestID).catch(reject);
	});
}

async function sendRequest(
	worker: Worker,
	request: Request,
	requestID: number,
): Promise<void> {
	let body: ArrayBuffer | null = null;
	if (request.body) {
		body = await request.arrayBuffer();
	}

	const workerRequest: WorkerRequest = {
		type: "request",
		request: {
			url: request.url,
			method: request.method,
			headers: Object.fromEntries(request.headers.entries()),
			body,
		},
		requestID,
	};

	if (body) {
		worker.postMessage(workerRequest, [body]);
	} else {
		worker.postMessage(workerRequest);
	}
}

/**
 * Gracefully shutdown a worker by closing all resources first
 */
async function gracefulShutdown(worker: Worker, timeout = 5000): Promise<void> {
	return new Promise<void>((resolve) => {
		let resolved = false;
		const finish = (reason: "clean" | "error" | "timeout") => {
			if (resolved) return;
			resolved = true;
			worker.removeEventListener("message", onMessage);
			worker.removeEventListener("error", onError);
			(worker as EventTarget).removeEventListener("close", onClose);
			if (reason === "timeout") {
				logger.warn("Worker shutdown timed out, forcing termination");
			}
			resolve();
		};

		function onMessage(event: MessageEvent): void {
			const message = event.data || event;
			if (message?.type === "shutdown-complete") finish("clean");
		}

		// If the worker emits an error event, it's already in a dead/dying
		// state — no point waiting the full timeout for a shutdown ack
		// it will never send.
		function onError(): void {
			finish("error");
		}

		function onClose(): void {
			finish("clean");
		}

		worker.addEventListener("message", onMessage);
		(worker as EventTarget).addEventListener("close", onClose);
		worker.addEventListener("error", onError);

		try {
			worker.postMessage({type: "shutdown"});
		} catch (_err) {
			// postMessage can throw on already-terminated workers; treat
			// as immediate completion.
			finish("error");
			return;
		}

		setTimeout(() => finish("timeout"), timeout);
	});
}

// ============================================================================
// Re-exports from runtime.ts
// ============================================================================

export {CustomLoggerStorage, type LoggerStorage};
export type {LoggerFactory} from "./runtime.js";
export {
	CustomDatabaseStorage,
	ZenDBFactory,
	createDatabaseFactory,
	type DatabaseStorage,
	type DatabaseConfig,
	type DatabaseFactory,
	type DatabaseUpgradeEvent,
} from "./runtime.js";
export type {BroadcastChannelBackend} from "./internal/broadcast-channel-backend.js";
