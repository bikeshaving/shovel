/**
 * @b9g/platform-node - Node.js platform adapter for Shovel
 *
 * Provides hot reloading, ESBuild integration, and optimized caching for Node.js environments.
 */

// Node.js built-ins
import * as HTTP from "node:http";
import {tmpdir} from "node:os";
import * as Path from "node:path";

// External packages
import {getLogger} from "@logtape/logtape";

// Re-exported for generated supervisor entries (same transitive-resolution
// rationale as @b9g/platform/runtime's getLogger re-export).
export {Worker as NodeWebWorker} from "@b9g/node-webworker";

// Internal @b9g/* packages
import {CustomCacheStorage} from "@b9g/cache";
import {
	BadRequest,
	InternalServerError,
	isHTTPError,
	HTTPError,
} from "@b9g/http-errors";
import {
	type PlatformDefaults,
	type Handler,
	type Server,
	type ServerOptions,
	type PlatformESBuildConfig,
	type EntryPoints,
	ServiceWorkerPool,
} from "@b9g/platform";
import {
	ShovelServiceWorkerRegistration,
	kServiceWorker,
	createCacheFactory,
	type ShovelConfig,
} from "@b9g/platform/runtime";
import {attachNodePoolWebSocketHandler} from "./_websocket.js";
// Re-exported so the generated worker can import the WebSocket adapter from
// this package's main entry — keeps the adapter module itself internal
// (`_websocket.ts`, not a published endpoint).
export {attachNodeWebSocketHandler} from "./_websocket.js";

const logger = getLogger(["shovel", "platform"]);

// A Host header is a hostname or IPv4 address, or a bracketed IPv6 literal,
// with an optional port. Anything else (e.g. "x/admin" or "x#") would let the
// client rewrite the pathname the handler sees.
const HOST_HEADER_RE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * Copy Web API response headers onto a Node.js response. Set-Cookie is the
 * one header that can't be comma-joined, so each value is sent separately.
 */
function setResponseHeaders(res: HTTP.ServerResponse, headers: Headers): void {
	headers.forEach((value, key) => {
		if (key !== "set-cookie") {
			res.setHeader(key, value);
		}
	});
	const setCookies = headers.getSetCookie();
	if (setCookies.length > 0) {
		res.setHeader("set-cookie", setCookies);
	}
}

/**
 * Build the Web API request URL from a Node.js request.
 *
 * The authority comes only from the (validated) Host header, or from the
 * server's own address when Host is absent (HTTP/1.0). The request-target
 * only ever contributes a path and query.
 */
function buildRequestURL(
	req: HTTP.IncomingMessage,
	fallbackHost: string,
	fallbackPort: number,
): URL {
	let authority = req.headers.host;
	if (authority === undefined || authority === "") {
		authority = fallbackHost.includes(":")
			? `[${fallbackHost}]:${fallbackPort}`
			: `${fallbackHost}:${fallbackPort}`;
	} else if (!HOST_HEADER_RE.test(authority)) {
		throw new BadRequest("Invalid Host header");
	}

	let target = req.url || "/";
	if (!target.startsWith("/")) {
		// Absolute-form (proxy-style) request-target: keep only path and query
		let absolute: URL;
		try {
			absolute = new URL(target);
		} catch (error) {
			throw new BadRequest("Invalid request target", {cause: error as Error});
		}
		if (absolute.protocol !== "http:" && absolute.protocol !== "https:") {
			throw new BadRequest("Invalid request target");
		}
		target = absolute.pathname + absolute.search;
	}

	let origin: URL;
	try {
		origin = new URL(`http://${authority}`);
	} catch (error) {
		throw new BadRequest("Invalid Host header", {cause: error as Error});
	}

	// Prefixing with "." keeps a target like "//evil.test/a" from being parsed
	// as a scheme-relative URL with its own authority.
	return new URL("." + target, origin);
}

// ============================================================================
// TYPES
// ============================================================================

/**
 * Node-specific Server extension. Exposes the underlying `http.Server` so
 * callers can attach WebSocket upgrade handling (see `attachNodeWebSocketHandler`).
 */
export interface NodeServer extends Server {
	readonly httpServer: HTTP.Server;
}

export interface NodePlatformOptions {
	/** Port for development server (default: 7777) */
	port?: number;
	/** Host for development server (default: localhost) */
	host?: string;
	/** Working directory for file resolution */
	cwd?: string;
	/** Number of worker threads (default: 1) */
	workers?: number;
	/** Shovel configuration (caches, directories, etc.) */
	config?: ShovelConfig;
}

// ============================================================================
// SERVICE WORKER CONTAINER
// ============================================================================

/**
 * Node.js ServiceWorkerContainer implementation
 * Manages ServiceWorker registrations backed by worker threads
 */
export class NodeServiceWorkerContainer
	extends EventTarget
	implements ServiceWorkerContainer
{
	#platform: NodePlatform;
	#pool?: ServiceWorkerPool;
	#cacheStorage?: CustomCacheStorage;
	#registration?: ShovelServiceWorkerRegistration;
	#readyPromise: Promise<ServiceWorkerRegistration>;
	#readyResolve?: (registration: ServiceWorkerRegistration) => void;

	// Standard ServiceWorkerContainer properties
	readonly controller: ServiceWorker | null;
	oncontrollerchange: ((ev: Event) => unknown) | null;
	onmessage: ((ev: MessageEvent) => unknown) | null;
	onmessageerror: ((ev: MessageEvent) => unknown) | null;

	constructor(platform: NodePlatform) {
		super();
		this.#platform = platform;
		this.#readyPromise = new Promise((resolve) => {
			this.#readyResolve = resolve;
		});
		this.controller = null;
		this.oncontrollerchange = null;
		this.onmessage = null;
		this.onmessageerror = null;
	}

	/**
	 * Register a ServiceWorker script
	 * Spawns worker threads and runs lifecycle
	 */
	async register(
		scriptURL: string | URL,
		options?: RegistrationOptions,
	): Promise<ServiceWorkerRegistration> {
		const urlStr =
			typeof scriptURL === "string" ? scriptURL : scriptURL.toString();
		const scope = options?.scope ?? "/";

		// Convert file:// URL to filesystem path, or resolve relative path
		let entryPath: string;
		if (urlStr.startsWith("file://")) {
			// Use URL to properly parse the file:// URL
			entryPath = new URL(urlStr).pathname;
		} else {
			entryPath = Path.resolve(this.#platform.options.cwd, urlStr);
		}

		// Try to load config.js for cache coordination (exists in built output)
		let config = this.#platform.options.config;
		const configPath = Path.join(Path.dirname(entryPath), "config.js");
		try {
			// eslint-disable-next-line no-restricted-syntax -- Import generated config at runtime
			const configModule = await import(configPath);
			config = configModule.config ?? config;
		} catch (error) {
			// config.js doesn't exist - use platform config instead
			logger.debug`Using platform config (no config.js found): ${error}`;
		}

		// Create cache storage for cross-worker coordination
		if (!this.#cacheStorage && config?.caches) {
			this.#cacheStorage = new CustomCacheStorage(
				createCacheFactory({configs: config.caches}),
			);
		}

		// Terminate any existing pool
		if (this.#pool) {
			await this.#pool.terminate();
		}

		// Create worker pool with cache storage
		this.#pool = new ServiceWorkerPool(
			{
				workerCount: this.#platform.options.workers,
				createWorker: (entrypoint) => this.#platform.createWorker(entrypoint),
			},
			entryPath,
			this.#cacheStorage,
		);

		// Initialize workers (waits for ready)
		await this.#pool.init();

		// Create registration to track state
		this.#registration = new ShovelServiceWorkerRegistration(scope, urlStr);
		this.#registration[kServiceWorker]._setState("activated");

		// Resolve ready promise
		this.#readyResolve?.(this.#registration);

		return this.#registration;
	}

	/**
	 * Get registration for scope
	 */
	async getRegistration(
		scope?: string,
	): Promise<ServiceWorkerRegistration | undefined> {
		if (
			scope === undefined ||
			scope === "/" ||
			scope === this.#registration?.scope
		) {
			return this.#registration;
		}
		return undefined;
	}

	/**
	 * Get all registrations
	 */
	async getRegistrations(): Promise<readonly ServiceWorkerRegistration[]> {
		return this.#registration ? [this.#registration] : [];
	}

	/**
	 * Start receiving messages (no-op in server context)
	 */
	startMessages(): void {
		// No-op
	}

	/**
	 * Ready promise - resolves when a registration is active
	 */
	get ready(): Promise<ServiceWorkerRegistration> {
		return this.#readyPromise;
	}

	/**
	 * Internal: Get worker pool for request handling
	 */
	get pool(): ServiceWorkerPool | undefined {
		return this.#pool;
	}

	/**
	 * Internal: Terminate workers and dispose cache storage
	 */
	async terminate(): Promise<void> {
		await this.#pool?.terminate();
		this.#pool = undefined;

		// Dispose cache storage (closes Redis connections, etc.)
		await this.#cacheStorage?.dispose();
		this.#cacheStorage = undefined;
	}

	/**
	 * Internal: Reload workers (for hot reload)
	 */
	async reloadWorkers(entrypoint: string): Promise<void> {
		await this.#pool?.reloadWorkers(entrypoint);
	}
}

// ============================================================================
// PLATFORM IMPLEMENTATION
// ============================================================================

/**
 * Node.js platform implementation
 * ServiceWorker entrypoint loader for Node.js with ESBuild VM system
 */
export class NodePlatform {
	readonly name: string;
	readonly serviceWorker: NodeServiceWorkerContainer;

	#options: {
		port: number;
		host: string;
		cwd: string;
		workers: number;
		config?: ShovelConfig;
	};
	#server?: NodeServer;
	#wsCleanup?: () => Promise<void>;

	constructor(options: NodePlatformOptions = {}) {
		this.name = "node";
		// eslint-disable-next-line no-restricted-properties -- Platform adapter entry point
		const cwd = options.cwd || process.cwd();

		this.#options = {
			port: options.port ?? 7777,
			host: options.host ?? "localhost",
			workers: options.workers ?? 1,
			cwd,
			config: options.config,
		};

		this.serviceWorker = new NodeServiceWorkerContainer(this);
	}

	/**
	 * Create a worker instance for the pool
	 * Can be overridden for testing
	 */
	async createWorker(entrypoint: string): Promise<Worker> {
		const {Worker: NodeWebWorker} = await import("@b9g/node-webworker");
		// Cast to Worker - our shim implements the core functionality but not all Web Worker APIs
		return new NodeWebWorker(entrypoint) as unknown as Worker;
	}

	/**
	 * Start the HTTP server, routing requests to ServiceWorker
	 */
	async listen(): Promise<Server> {
		const pool = this.serviceWorker.pool;
		if (!pool) {
			throw new Error(
				"No ServiceWorker registered. Call serviceWorker.register() first.",
			);
		}

		this.#server = this.createServer((request) => pool.handleRequest(request));

		// If the pool also needs to handle WebSocket upgrades, wire the
		// platform adapter for pool-mode frame routing.
		const poolWithWs = pool as typeof pool & {
			handleUpgradeRequest?: (
				request: Request,
			) => Promise<Response | {upgrade: true; connectionID: string}>;
			setWebSocketHandlers?: (h: {
				sendFrame: (id: string, data: string | ArrayBuffer) => void;
				closeConnection: (id: string, code?: number, reason?: string) => void;
			}) => void;
			sendWebSocketOpen?: (id: string) => void;
			sendWebSocketMessage?: (id: string, data: string | ArrayBuffer) => void;
			sendWebSocketClose?: (
				id: string,
				code: number,
				reason: string,
				wasClean: boolean,
			) => void;
		};
		if (typeof poolWithWs.setWebSocketHandlers === "function") {
			this.#wsCleanup = attachNodePoolWebSocketHandler(
				this.#server.httpServer,
				poolWithWs,
			);
		}

		await this.#server.listen();
		return this.#server;
	}

	/**
	 * Close the server and terminate workers
	 */
	async close(): Promise<void> {
		// Close pooled WebSockets BEFORE httpServer.close(): close(cb) only
		// completes when every connection (including hijacked upgrade sockets)
		// has ended, so an open WebSocket would deadlock shutdown here.
		if (this.#wsCleanup) {
			await this.#wsCleanup();
			this.#wsCleanup = undefined;
		}
		await this.#server?.close();
		await this.serviceWorker.terminate();
	}

	/**
	 * Get options for testing
	 */
	get options() {
		return this.#options;
	}

	/**
	 * Create HTTP server for Node.js
	 */
	createServer(handler: Handler, options: ServerOptions = {}): NodeServer {
		const port = options.port ?? this.#options.port;
		const host = options.host ?? this.#options.host;
		let actualPort = port;

		// Create HTTP server with Web API Request/Response conversion
		const httpServer = HTTP.createServer(async (req, res) => {
			try {
				// Convert Node.js request to Web API Request
				const url = buildRequestURL(req, host, actualPort);
				const hasBody = req.method !== "GET" && req.method !== "HEAD";
				const request = new Request(url, {
					method: req.method,
					headers: req.headers as HeadersInit,
					// Node.js IncomingMessage can be used as body (it's a readable stream)
					body: hasBody ? (req as any) : undefined,
					// Required by Node.js when Request has a streaming body
					duplex: hasBody ? "half" : undefined,
				} as RequestInit);

				// Handle request via provided handler
				const response = await handler(request);

				// Convert Web API Response to Node.js response
				res.statusCode = response.status;
				res.statusMessage = response.statusText;

				// Set headers
				setResponseHeaders(res, response.headers);

				// Stream response body
				if (response.body) {
					const reader = response.body.getReader();
					const pump = async () => {
						const {done, value} = await reader.read();
						if (done) {
							res.end();
						} else {
							res.write(value);
							await pump();
						}
					};
					await pump();
				} else {
					res.end();
				}
			} catch (error) {
				const err = error instanceof Error ? error : new Error(String(error));

				// Convert to HTTPError for consistent response format
				const httpError = isHTTPError(error)
					? (error as HTTPError)
					: new InternalServerError(err.message, {cause: err});

				// Log at appropriate level: warn for 4xx (client errors), error for 5xx (server errors)
				if (httpError.status >= 500) {
					logger.error("Request error: {error}", {error: err});
				} else {
					logger.warn("Request error: {status} {error}", {
						status: httpError.status,
						error: err,
					});
				}

				// Fails closed: an unset MODE must not leak stack traces.
				const isDev = import.meta.env?.MODE === "development";
				const response = httpError.toResponse(isDev);

				// Write response to Node.js res
				res.statusCode = response.status;
				setResponseHeaders(res, response.headers);
				res.end(await response.text());
			}
		});

		let isListening = false;

		return {
			async listen() {
				return new Promise<void>((resolve, reject) => {
					httpServer.listen(port, host, () => {
						// Get actual assigned port (important when port is 0)
						const addr = httpServer.address();
						if (addr && typeof addr === "object") {
							actualPort = addr.port;
						}
						logger.info("Server started", {
							host,
							port: actualPort,
							url: `http://${host}:${actualPort}`,
						});
						isListening = true;
						resolve();
					});

					httpServer.on("error", (error) => {
						reject(error);
					});
				});
			},
			async close() {
				return new Promise<void>((resolve) => {
					httpServer.close(() => {
						isListening = false;
						resolve();
					});
				});
			},
			address: () => ({port: actualPort, host}),
			get url() {
				return `http://${host}:${actualPort}`;
			},
			/** @internal Exposed for WebSocket upgrade attachment. */
			get httpServer() {
				return httpServer;
			},
			get ready() {
				return isListening;
			},
		};
	}

	/**
	 * Reload workers for hot reloading (called by CLI)
	 * @deprecated Use serviceWorker.reloadWorkers() instead
	 * @param entrypoint - Path to the new entrypoint (hashed filename)
	 */
	async reloadWorkers(entrypoint: string): Promise<void> {
		await this.serviceWorker.reloadWorkers(entrypoint);
	}

	/**
	 * Get entry points for bundling.
	 *
	 * Development mode:
	 * - worker.js: Single worker with message loop (develop command acts as supervisor)
	 *
	 * Production mode:
	 * - index.js: Supervisor that spawns workers and manages lifecycle
	 * - worker.js: Worker that either runs its own HTTP server (single-worker)
	 *   or uses message loop (multi-worker, supervisor owns the HTTP server)
	 */
	getEntryPoints(
		userEntryPath: string,
		mode: "development" | "production",
	): EntryPoints {
		// Development worker: uses message loop (develop command owns the HTTP server)
		const devWorkerCode = `// Node.js Development Worker
import {parentPort} from "node:worker_threads";
import {configureLogging, initWorkerRuntime, runLifecycle, startWorkerMessageLoop} from "@b9g/platform/runtime";
import {config} from "shovel:config";

await configureLogging(config.logging);

// Initialize worker runtime (installs ServiceWorker globals)
// Single-worker dev mode uses direct cache (no PostMessage overhead)
const {registration, databases} = await initWorkerRuntime({config, usePostMessage: config.workers > 1});

// Import user code (registers event handlers)
await import("${userEntryPath}");

// Run ServiceWorker lifecycle (stage from config.lifecycle if present)
await runLifecycle(registration, config.lifecycle?.stage);

// Start message loop for request handling, or signal ready and exit in lifecycle-only mode
if (config.lifecycle) {
	parentPort?.postMessage({type: "ready"});
	// Clean shutdown after lifecycle
	if (databases) await databases.closeAll();
	process.exit(0);
} else {
	startWorkerMessageLoop({registration, databases});
}
`;

		if (mode === "development") {
			// Development: single worker file (develop command manages the process)
			return {worker: devWorkerCode};
		}

		// Production worker: branches based on worker count
		// - Single worker: creates own HTTP server (no postMessage overhead)
		// - Multi-worker: uses message loop (supervisor owns the HTTP server)
		const prodWorkerCode = `// Node.js Production Worker
import {parentPort} from "node:worker_threads";
import {getLogger, configureLogging, initWorkerRuntime, runLifecycle, startWorkerMessageLoop, dispatchRequest} from "@b9g/platform/runtime";
import NodePlatform, {attachNodeWebSocketHandler} from "@b9g/platform-node";
import {config} from "shovel:config";

await configureLogging(config.logging);
const logger = getLogger(["shovel", "platform"]);

const directMode = config.workers <= 1;

// Track resources for shutdown
let server;
let databases;
let detachWs;

// Register shutdown handler before async startup
parentPort?.on("message", async (event) => {
	if (event.type === "shutdown") {
		logger.info("Worker shutting down");
		if (detachWs) await detachWs();
		if (server) await server.close();
		if (databases) await databases.closeAll();
		parentPort?.postMessage({type: "shutdown-complete"});
	}
});

// Initialize worker runtime (usePostMessage: false when worker owns the server)
const result = await initWorkerRuntime({config, usePostMessage: !directMode});
const registration = result.registration;
databases = result.databases;

// Import user code (registers event handlers)
await import("${userEntryPath}");

// Run ServiceWorker lifecycle (stage from config.lifecycle if present)
await runLifecycle(registration, config.lifecycle?.stage);

if (config.lifecycle) {
	parentPort?.postMessage({type: "ready"});
	if (databases) await databases.closeAll();
	process.exit(0);
} else if (directMode) {
	// Single worker: create own HTTP server and wire WebSocket upgrade handling
	const platform = new NodePlatform({port: config.port, host: config.host});
	server = platform.createServer(
		(request) => dispatchRequest(registration, request),
	);
	detachWs = attachNodeWebSocketHandler(server.httpServer, registration);
	await server.listen();
	parentPort?.postMessage({type: "ready"});
	logger.info("Worker started (direct mode)", {port: config.port});
} else {
	// Multi-worker: use message loop (supervisor owns the HTTP server)
	startWorkerMessageLoop({registration, databases});
}
`;

		// Production: supervisor + worker
		const supervisorCode = `// Node.js Production Supervisor
import {getLogger, configureLogging} from "@b9g/platform/runtime";
import NodePlatform, {NodeWebWorker as Worker} from "@b9g/platform-node";
import {config} from "shovel:config";

await configureLogging(config.logging);
const logger = getLogger(["shovel", "platform"]);

logger.info("Starting production server", {port: config.port, workers: config.workers});

// Initialize platform and register ServiceWorker
// Override createWorker to use the imported Worker class (avoids require() issues with ESM)
const platform = new NodePlatform({port: config.port, host: config.host, workers: config.workers});
platform.createWorker = (entrypoint) => new Worker(entrypoint);
await platform.serviceWorker.register(new URL("./worker.js", import.meta.url).href);
await platform.serviceWorker.ready;

// Single worker owns its own HTTP server — skip platform.listen()
if (config.workers > 1) {
	await platform.listen();
}

logger.info("Server started", {port: config.port, host: config.host, workers: config.workers});

// Graceful shutdown
const handleShutdown = async () => {
	logger.info("Shutting down");
	await platform.close();
	process.exit(0);
};
process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);
`;

		return {
			supervisor: supervisorCode,
			worker: prodWorkerCode,
		};
	}

	/**
	 * Get Node.js-specific esbuild configuration
	 *
	 * Note: Node.js doesn't support import.meta.env natively, so we alias it
	 * to process.env for compatibility with code that uses Vite-style env access.
	 */
	getESBuildConfig(): PlatformESBuildConfig {
		return {
			platform: "node",
			// Only `node:*` scheme here — esbuild's `platform: "node"` already
			// externalizes every real Node builtin automatically. Do NOT spread
			// `builtinModules`: under Bun that list contains non-Node packages
			// ("ws", "undici", "bun:*") which must stay bundled.
			external: ["node:*", "better-sqlite3"],
			define: {
				// Node.js doesn't support import.meta.env, alias to process.env
				"import.meta.env": "process.env",
			},
		};
	}

	/**
	 * Get Node.js-specific defaults for config generation
	 *
	 * Provides default directories (server, public, tmp) that work
	 * out of the box for Node.js deployments.
	 */
	getDefaults(): PlatformDefaults {
		return {
			caches: {
				"*": {
					module: "@b9g/cache/memory",
					export: "MemoryCache",
				},
			},
			directories: {
				server: {
					module: "@b9g/filesystem/node-fs",
					export: "NodeFSDirectory",
					path: "[outdir]/server",
				},
				public: {
					module: "@b9g/filesystem/node-fs",
					export: "NodeFSDirectory",
					path: "[outdir]/public",
				},
				tmp: {
					module: "@b9g/filesystem/node-fs",
					export: "NodeFSDirectory",
					path: "[tmpdir]",
				},
			},
			indexedDB: {
				module: "@b9g/indexeddb/sqlite",
				export: "SQLiteBackend",
				path: "[outdir]/data",
			},
		};
	}

	/**
	 * Dispose of platform resources
	 */
	async dispose(): Promise<void> {
		// Close server first
		await this.close();

		// Dispose ServiceWorker container (terminates workers, closes cache storage)
		await this.serviceWorker.terminate();
	}

	// =========================================================================
	// Config Expression Method Overrides
	// =========================================================================

	/**
	 * Get the OS temp directory (Node.js-specific implementation)
	 */
	tmpdir(): string {
		return tmpdir();
	}
}

/**
 * Default export for easy importing
 */
export default NodePlatform;

/**
 * Platform's default cache implementation.
 * Re-exported so config can reference: { module: "@b9g/platform-node", export: "DefaultCache" }
 */
export {MemoryCache as DefaultCache} from "@b9g/cache/memory";
