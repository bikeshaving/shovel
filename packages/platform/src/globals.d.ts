/// <reference lib="webworker" />

/**
 * Global type declarations for Shovel ServiceWorker environment.
 *
 * These types augment the global scope with Shovel-specific APIs
 * that are installed by ServiceWorkerGlobals.
 *
 * Usage: Include this file in your tsconfig.json "include" array
 * or reference it with /// <reference types="@b9g/platform/globals" />
 */

import type {DirectoryStorage} from "@b9g/filesystem";
import type {Logger} from "@logtape/logtape";

declare global {
	/**
	 * Logger storage API for accessing named loggers.
	 * @example const logger = self.loggers.get(["app"]);
	 * @example const dbLogger = self.loggers.get(["app", "db"]);
	 */
	interface LoggerStorage {
		get(categories: string[]): Logger;
	}

	/**
	 * Upgrade event passed to onUpgrade callback during database.open().
	 */
	interface DatabaseUpgradeEvent {
		/** The database being upgraded */
		db: unknown;

		/** Previous database version (0 if new) */
		oldVersion: number;

		/** Target version being opened */
		newVersion: number;

		/** Register a promise that must complete before open() resolves */
		waitUntil(promise: Promise<unknown>): void;
	}

	/**
	 * Opens the databases configured in shovel.json, like IndexedDB's IDBFactory
	 * but with promises.
	 *
	 * @example
	 * // In activate - open with migrations
	 * await self.zenDB.open("main", 2, (e) => {
	 *   e.waitUntil(runMigrations(e));
	 * });
	 *
	 * // In fetch - the same connection
	 * const db = await self.zenDB.open("main");
	 */
	interface ZenDBFactory {
		/**
		 * Open a database, running migrations if needed. Without a version,
		 * resolves to the connection this worker already has.
		 */
		open(
			name: string,
			version?: number,
			onUpgrade?: (event: DatabaseUpgradeEvent) => void,
		): Promise<unknown>;

		/** Close a specific database */
		close(name: string): Promise<void>;

		/** Close all databases */
		closeAll(): Promise<void>;
	}

	/** @deprecated Use ZenDBFactory, the type of `self.zenDB`. */
	interface DatabaseStorage {
		/** @deprecated Use `self.zenDB.open(name, version, onUpgrade)`. */
		open(
			name: string,
			version: number,
			onUpgrade?: (event: DatabaseUpgradeEvent) => void,
		): Promise<unknown>;

		/** @deprecated Use `await self.zenDB.open(name)`. */
		get(name: string): unknown;

		/** @deprecated Use `self.zenDB.close(name)`. */
		close(name: string): Promise<void>;

		/** @deprecated Use `self.zenDB.closeAll()`. */
		closeAll(): Promise<void>;
	}

	/**
	 * Directory storage API for accessing named directories.
	 * @example const uploads = await directories.open("uploads");
	 */
	var directories: DirectoryStorage;

	/**
	 * Logger storage API for accessing named loggers.
	 * @example const logger = self.loggers.get(["app"]);
	 * @example const dbLogger = self.loggers.get(["app", "db"]);
	 */
	var loggers: LoggerStorage;

	/**
	 * Opens the databases configured in shovel.json.
	 * @example const db = await self.zenDB.open("main");
	 */
	var zenDB: ZenDBFactory;

	/** @deprecated Use `self.zenDB`. */
	var databases: DatabaseStorage;

	/**
	 * IndexedDB factory for structured storage.
	 * @example
	 * const request = self.indexedDB.open("mydb", 1);
	 * request.onupgradeneeded = (event) => {
	 *   const db = request.result;
	 *   db.createObjectStore("store", { keyPath: "id" });
	 * };
	 */
	var indexedDB: IDBFactory;

	/**
	 * Environment variables available via import.meta.env
	 * Works across all platforms (Node/Bun via esbuild shim, Cloudflare natively)
	 */
	interface ImportMetaEnv {
		readonly [key: string]: string | undefined;
	}

	interface ImportMeta {
		readonly env: ImportMetaEnv;
	}

	/**
	 * What a fetch handler accepts a WebSocket upgrade with.
	 */
	interface WebSocketUpgradeInit<Data = unknown> {
		/**
		 * Stored with the connection and available as `data` on every
		 * websocket event's `source`, typically who the user is. It is
		 * structured-cloned when the upgrade is accepted, so it must be
		 * cloneable. On Cloudflare it is kept in the socket's hibernation
		 * attachment, which has a small size limit: store identifiers, not
		 * documents. A connection whose state doesn't fit is closed with 1011.
		 */
		data?: Data;

		/**
		 * Other origins whose pages may open this connection, written as
		 * browsers send them (`"https://app.example.com"`, with no trailing
		 * slash), or `"*"` for any. Pages on the server's own origin, and
		 * clients that send no `Origin` header, are always allowed. Everything
		 * else gets a 403.
		 *
		 * With `"*"`, any site can open a socket that carries your visitors'
		 * cookies, so use it only when cookies don't identify the user.
		 */
		origin?: string | string[];
	}

	/**
	 * Server-side handle to an open WebSocket connection, the `source` of
	 * every websocket event. `Data` is the type of the `data` the upgrade was
	 * accepted with; name it on the event to type `event.source.data`.
	 *
	 * Handles do not survive hibernation: use one only within the event
	 * handler that received it. To reach a connection from anywhere else,
	 * publish on a BroadcastChannel it has subscribed to.
	 *
	 * @example
	 * type User = {userId: string};
	 *
	 * self.addEventListener("fetch", (event) => {
	 *   if (new URL(event.request.url).pathname === "/ws") {
	 *     // Answers a request that isn't a WebSocket handshake with 426
	 *     event.upgradeWebSocket(authenticate(event.request));
	 *     return;
	 *   }
	 *   event.respondWith(new Response("..."));
	 * });
	 *
	 * async function authenticate(
	 *   request: Request,
	 * ): Promise<WebSocketUpgradeInit<User> | Response> {
	 *   const user = await getUser(request);
	 *   if (!user) return new Response("Unauthorized", {status: 401});
	 *   return {data: {userId: user.id}};
	 * }
	 *
	 * self.addEventListener("websocketopen", (event: WebSocketOpenEvent<User>) => {
	 *   const {userId} = event.source.data;
	 *   event.source.subscribe(`user:${userId}`);
	 * });
	 */
	interface WebSocketConnection<Data = unknown> {
		/** Stable, runtime-assigned connection id. Persists across hibernation. */
		readonly id: string;

		/** The URL of the request that was upgraded. */
		readonly url: string;

		/** A copy of the `data` the upgrade was accepted with. */
		readonly data: Data;

		/**
		 * Send a message on this connection.
		 *
		 * On Node and Bun, a client that has stopped reading is disconnected
		 * (1006) once more than 16 MiB is waiting to go out to it. Cloudflare
		 * doesn't report how much is waiting, so there an app that sends a lot
		 * to clients it doesn't trust should limit it, for example by waiting
		 * for the client to acknowledge messages.
		 */
		send(data: string | ArrayBuffer): void;

		/**
		 * Close this connection. Throws an "InvalidAccessError" DOMException
		 * for a code other than 1000-1003, 1007-1014 or 3000-4999, and a
		 * "SyntaxError" DOMException for a reason over 123 bytes of UTF-8.
		 */
		close(code?: number, reason?: string): void;

		/**
		 * Subscribe this connection to a BroadcastChannel by name. Every
		 * message posted on that channel, from any isolate, is sent on this
		 * connection: strings and ArrayBuffers as they are, typed arrays as
		 * binary, anything else as JSON. Survives hibernation.
		 *
		 * Socket subscriptions share one namespace with every other
		 * BroadcastChannel in the app. Prefix the channels sockets use, and
		 * never subscribe to a name built from unchecked client input: it
		 * could name a channel the app uses internally.
		 */
		subscribe(channel: string): void;

		/** Remove a subscription. */
		unsubscribe(channel: string): void;
	}

	/**
	 * FetchEvent augmentation for WebSocket upgrades.
	 */
	interface FetchEvent {
		/**
		 * Handle this request by upgrading it to a WebSocket, in place of
		 * `respondWith()`. Like `respondWith()`, it must be called during the
		 * synchronous part of the handler, and it takes a promise so the
		 * decision can wait on async work such as authentication.
		 *
		 * - `undefined` or `{data, origin}` (or a promise of one) accepts the upgrade,
		 *   and the connection dispatches `websocketopen` once its socket is
		 *   live.
		 * - A Response (or a promise of one) rejects the upgrade and is sent
		 *   instead.
		 * - A promise that rejects is handled like a throwing fetch handler:
		 *   an HTTPError's status, otherwise a 500. So is any other value.
		 *
		 * On a request that isn't a WebSocket handshake (a GET with
		 * `Upgrade: websocket`), it responds 426 Upgrade Required instead.
		 *
		 * Browsers let any site open a WebSocket to your server, and can send
		 * your cookies with it, so an upgrade from a page on another origin is
		 * answered with 403 unless `origin` allows it. The server's own origin
		 * is taken from the request's URL, so a proxy in front has to pass the
		 * `Host` header through, or the public origin has to be listed. Behind
		 * a proxy that handles TLS the server can't tell `http:` from `https:`,
		 * and allows both for its own host: use HSTS to keep browsers off the
		 * `http:` one.
		 *
		 * @example
		 * event.upgradeWebSocket({origin: "https://app.example.com"});
		 */
		upgradeWebSocket(
			init?:
				WebSocketUpgradeInit |
				Response |
				Promise<WebSocketUpgradeInit | Response | undefined>,
		): void;
	}

	/**
	 * Fired once an accepted connection is open, before any of its messages.
	 * Subscribe and send here.
	 *
	 * The connection's messages wait until the open handlers have finished,
	 * including work after an `await` and promises passed to `waitUntil()`,
	 * so a message handler can rely on what open set up. A rejection is
	 * logged and messages then proceed. The wait is bounded: if open hasn't
	 * settled after 10 seconds, a warning is logged and messages are
	 * delivered while it carries on.
	 */
	interface WebSocketOpenEvent<Data = unknown> extends ExtendableEvent {
		/** The new connection. */
		readonly source: WebSocketConnection<Data>;
	}

	/**
	 * Fired when a message is received on an open connection. Follows the
	 * `ExtendableMessageEvent.source` pattern. Handlers for one connection
	 * start in arrival order, but work after an `await` may interleave with
	 * the next message's handler.
	 *
	 * @example
	 * self.addEventListener("websocketmessage", (event) => {
	 *   event.source.send(`echo: ${event.data}`);
	 * });
	 */
	interface WebSocketMessageEvent<Data = unknown> extends ExtendableEvent {
		/** The connection that sent this message. */
		readonly source: WebSocketConnection<Data>;

		/**
		 * The message payload. On Node and Bun, a message over 16 MiB closes
		 * the connection instead of being delivered.
		 */
		readonly data: string | ArrayBuffer;
	}

	/**
	 * Fired when a connection closes. Afterwards its subscriptions are
	 * removed and its id is released.
	 *
	 * @example
	 * self.addEventListener("websocketclose", async (event) => {
	 *   await storage.srem("room:lobby", event.source.id);
	 * });
	 */
	interface WebSocketCloseEvent<Data = unknown> extends ExtendableEvent {
		/** The closed connection. Sending on it does nothing. */
		readonly source: WebSocketConnection<Data>;

		/** Close code, per RFC 6455. */
		readonly code: number;

		/** Close reason. */
		readonly reason: string;

		/** Whether the closing handshake completed cleanly. */
		readonly wasClean: boolean;
	}

	/**
	 * Overloads that let a websocket listener name its connection's `Data`,
	 * as in `(event: WebSocketMessageEvent<User>) => ...`. The event map
	 * below can only hold `WebSocketMessageEvent<unknown>`, which such a
	 * listener isn't assignable from.
	 */
	interface WorkerGlobalScope {
		addEventListener<Data>(
			type: "websocketopen",
			listener: (this: WorkerGlobalScope, ev: WebSocketOpenEvent<Data>) => any,
			options?: boolean | AddEventListenerOptions,
		): void;
		addEventListener<Data>(
			type: "websocketmessage",
			listener: (
				this: WorkerGlobalScope,
				ev: WebSocketMessageEvent<Data>,
			) => any,
			options?: boolean | AddEventListenerOptions,
		): void;
		addEventListener<Data>(
			type: "websocketclose",
			listener: (this: WorkerGlobalScope, ev: WebSocketCloseEvent<Data>) => any,
			options?: boolean | AddEventListenerOptions,
		): void;
	}

	function addEventListener<Data>(
		type: "websocketopen",
		listener: (this: WorkerGlobalScope, ev: WebSocketOpenEvent<Data>) => any,
		options?: boolean | AddEventListenerOptions,
	): void;
	function addEventListener<Data>(
		type: "websocketmessage",
		listener: (this: WorkerGlobalScope, ev: WebSocketMessageEvent<Data>) => any,
		options?: boolean | AddEventListenerOptions,
	): void;
	function addEventListener<Data>(
		type: "websocketclose",
		listener: (this: WorkerGlobalScope, ev: WebSocketCloseEvent<Data>) => any,
		options?: boolean | AddEventListenerOptions,
	): void;

	/**
	 * Augment WorkerGlobalScopeEventMap with ServiceWorker events.
	 *
	 * TypeScript's lib.webworker.d.ts declares `self` as `WorkerGlobalScope`, not
	 * `ServiceWorkerGlobalScope`. This means `self.addEventListener("fetch", ...)`
	 * doesn't know about FetchEvent. See: https://github.com/microsoft/TypeScript/issues/14877
	 *
	 * Rather than trying to redeclare `self` (which causes conflicts), we augment
	 * the base WorkerGlobalScopeEventMap to include ServiceWorker-specific events.
	 * This allows `self.addEventListener("fetch", (event) => ...)` to correctly
	 * infer `event` as `FetchEvent`.
	 */
	interface WorkerGlobalScopeEventMap {
		fetch: FetchEvent;
		install: ExtendableEvent;
		activate: ExtendableEvent;
		message: ExtendableMessageEvent;
		messageerror: MessageEvent;
		websocketopen: WebSocketOpenEvent;
		websocketmessage: WebSocketMessageEvent;
		websocketclose: WebSocketCloseEvent;
	}

	/**
	 * When both DOM and WebWorker libs are included (universal/isomorphic code),
	 * the DOM lib's addEventListener overload on Window takes priority and infers
	 * events as `Event` instead of `FetchEvent`/`ExtendableEvent`. This augmentation
	 * adds a ServiceWorker-aware overload to Window so inference works in both contexts.
	 */
	interface Window {
		addEventListener<K extends keyof WorkerGlobalScopeEventMap>(
			type: K,
			listener: (this: Window, ev: WorkerGlobalScopeEventMap[K]) => any,
			options?: boolean | AddEventListenerOptions,
		): void;
	}
}

export {};
