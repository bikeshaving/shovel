/**
 * Runs a Shovel app inside a browser Service Worker.
 *
 * The generated entry calls startServiceWorker(), in the worker's first and
 * only synchronous evaluation. Browsers ignore event handlers added later and
 * reject top-level await, so everything here that has to be waited for is
 * waited for inside an event.
 */

import {setAssetsManifest, type AssetManifest} from "@b9g/assets/manifest";
import {CustomDirectoryStorage} from "@b9g/filesystem";
import {
	InternalServerError,
	isHTTPError,
	type HTTPError,
} from "@b9g/http-errors";
import {
	ServiceWorkerGlobals,
	ShovelServiceWorkerRegistration,
	ShovelFetchEvent,
	CustomLoggerStorage,
	configureLogging,
	createCacheFactory,
	createDirectoryFactory,
	dispatchRequest,
	kServiceWorker,
	runLifecycle,
	type ShovelConfig,
} from "@b9g/platform/runtime";
import {getLogger} from "@logtape/logtape";
import {AsyncVariable} from "./async-context-stub.js";
import {WebCacheStorage} from "./caches.js";
import {
	deleteStaleAssetCaches,
	precacheAssets,
} from "./internal/asset-cache.js";
import {WebCookieStore} from "./internal/cookie-store.js";
import {
	natives,
	restoreNativeGlobals,
	unlockGlobals,
} from "./internal/natives.js";

export type {ShovelConfig};

const logger = getLogger(["shovel", "platform"]);

/** Paths of the dev server itself, which the app must not answer */
const DEV_PATH = "/__shovel/";
const DEV_SCRIPT = `<script type="module" src="${DEV_PATH}client.js"></script>`;

/** The limit ServiceWorkerGlobals.fetch() has on other platforms */
const MAX_FETCH_DEPTH = 10;

export interface StartOptions {
	/** From the shovel:config virtual module */
	config: ShovelConfig;
	/** From the shovel:assets virtual module */
	assets: AssetManifest;
	/** Evaluates the app's module, synchronously */
	loadApp: () => void;
	/** Add the live reload script to pages, and show HTTP errors in detail */
	development?: boolean;
}

// ============================================================================
// EVENTS
// ============================================================================

interface EventSource {
	request: Request;
	waitUntil: (promise: Promise<unknown>) => void;
	/** Missing for a request the app makes to itself */
	native?: FetchEvent;
}

/** The fetch event the app gets */
export class WebFetchEvent extends ShovelFetchEvent {
	declare readonly cookieStore: WebCookieStore;

	constructor({request, waitUntil, native}: EventSource) {
		super(request, {platformWaitUntil: waitUntil});
		// Object.assign because the base class declares these readonly
		Object.assign(this, {cookieStore: new WebCookieStore()});
		if (native) {
			Object.assign(this, {
				clientId: native.clientId,
				resultingClientId: native.resultingClientId,
				handled: native.handled,
				preloadResponse: native.preloadResponse,
			});
		}
	}
}

/** What a request the app makes to itself needs to know about its parent */
interface Dispatch {
	depth: number;
	waitUntil: (promise: Promise<unknown>) => void;
}

const currentDispatch = new AsyncVariable<Dispatch>({name: "dispatch"});

/** Requests without a response yet; see installCookieStore() */
let pendingRequests = 0;

/**
 * Give a request to the app. Returns null if the app does not call
 * respondWith(), which is known at once: listeners run synchronously.
 */
function dispatch(
	registration: ShovelServiceWorkerRegistration,
	source: EventSource,
	depth: number,
): Promise<Response> | null {
	const event = new WebFetchEvent(source);
	const response = currentDispatch.run(
		{depth, waitUntil: source.waitUntil},
		() => dispatchRequest(registration, event),
	);
	if (!event.hasResponded()) {
		response.catch((error) => {
			logger.debug("The app did not handle {url}: {error}", {
				url: source.request.url,
				error,
			});
		});
		return null;
	}
	pendingRequests++;
	return (async () => {
		try {
			const result = await response;
			await event.cookieStore.commit();
			return result;
		} finally {
			pendingRequests--;
		}
	})();
}

// ============================================================================
// RESPONSES
// ============================================================================

function toErrorResponse(error: unknown, development: boolean): Response {
	logger.error("Request failed: {error}", {error});
	const httpError: HTTPError = isHTTPError(error)
		? error
		: new InternalServerError(
				error instanceof Error ? error.message : String(error),
				{cause: error instanceof Error ? error : undefined},
			);
	return httpError.toResponse(development);
}

/** Make a response acceptable to the browser */
function toBrowserResponse(
	response: Response,
	request: Request,
	development: boolean,
): Response {
	const isPage =
		development &&
		request.destination === "document" &&
		response.body !== null &&
		!!response.headers.get("content-type")?.includes("text/html");
	// A navigation fails if its response has followed a redirect, as one from
	// fetch() may have. A new response with the same content has not.
	const isRedirected = response.redirected && request.redirect !== "follow";
	if (!isPage && !isRedirected) return response;

	const {status, statusText} = response;
	const headers = new Headers(response.headers);
	if (!isPage) {
		return new Response(response.body, {status, statusText, headers});
	}
	headers.delete("content-length");
	headers.delete("etag");
	const body = response.body!.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			flush(controller) {
				controller.enqueue(new TextEncoder().encode(DEV_SCRIPT));
			},
		}),
	);
	return new Response(body, {status, statusText, headers});
}

// ============================================================================
// GLOBALS
// ============================================================================

/**
 * `fetch()` for the app. A relative URL is answered by the app itself, as on
 * other platforms, but with the real origin, and falls back to the network if
 * the app does not handle it.
 */
function createFetch(
	registration: ShovelServiceWorkerRegistration,
): typeof fetch {
	return async function fetch(input, init) {
		if (typeof input !== "string" || !/^(?:\/(?!\/)|\.\/)/.test(input)) {
			return natives.fetch!(input, init);
		}
		// Without a native AsyncContext the depth is lost after an await, so
		// this only stops a loop whose requests are made synchronously
		const parent = currentDispatch.get();
		const depth = (parent?.depth ?? 0) + 1;
		if (depth > MAX_FETCH_DEPTH) {
			throw new Error(`Maximum self-fetch depth (${MAX_FETCH_DEPTH}) exceeded`);
		}
		const request = new Request(new URL(input, location.origin), init);
		const waitUntil = parent?.waitUntil ?? (() => {});
		return (
			dispatch(registration, {request, waitUntil}, depth) ??
			natives.fetch!(request)
		);
	} as typeof fetch;
}

/**
 * `self.cookieStore` is the current request's store. After an await the
 * browser cannot say which request is current, and the global then throws
 * instead of returning undefined or guessing.
 */
function installCookieStore(): void {
	const getCurrent = Object.getOwnPropertyDescriptor(
		globalThis,
		"cookieStore",
	)!.get!;
	Object.defineProperty(globalThis, "cookieStore", {
		configurable: true,
		get() {
			const store = getCurrent();
			if (!store && pendingRequests > 0) {
				throw new DOMException(
					"self.cookieStore is not available here: browsers cannot tell which " +
						"request is current after an await. Use event.cookieStore.",
					"InvalidStateError",
				);
			}
			return store;
		},
	});
}

function installGlobals(
	registration: ShovelServiceWorkerRegistration,
	config: ShovelConfig,
): void {
	unlockGlobals();
	new ServiceWorkerGlobals({
		registration,
		caches: new WebCacheStorage(
			createCacheFactory({configs: config.caches ?? {}}),
		),
		directories: new CustomDirectoryStorage(
			createDirectoryFactory(config.directories ?? {}),
		),
		loggers: new CustomLoggerStorage((categories) => getLogger(categories)),
	}).install();
	restoreNativeGlobals();
	globalThis.fetch = createFetch(registration);
	installCookieStore();
}

// ============================================================================
// STARTUP
// ============================================================================

/**
 * Start the app in a browser Service Worker. Must be called synchronously
 * while the worker's script is evaluated.
 */
export function startServiceWorker({
	config,
	assets,
	loadApp,
	development = false,
}: StartOptions): void {
	const registration = new ShovelServiceWorkerRegistration();
	const worker = registration[kServiceWorker];

	setAssetsManifest(assets);
	installGlobals(registration, config);

	const ready = configureLogging(config.logging ?? {});
	// Reported here as well, because only an install waits for it
	ready.catch((error) => {
		logger.error("Could not configure logging: {error}", {error});
	});

	natives.addEventListener("install", (event) => {
		const install = async () => {
			await ready;
			await precacheAssets();
			await runLifecycle(registration, "install");
			// Take over from the previous build at once, as a server restart does
			await natives.skipWaiting();
		};
		(event as ExtendableEvent).waitUntil(install());
	});

	natives.addEventListener("activate", (event) => {
		const activate = async () => {
			// The browser may have restarted the worker since it was installed
			if (worker.state === "parsed") worker._setState("installed");
			try {
				await ready;
				await runLifecycle(registration, "activate");
			} finally {
				// The browser activates the worker even if its handlers fail
				await deleteStaleAssetCaches();
				await natives.clients!.claim();
			}
		};
		(event as ExtendableEvent).waitUntil(activate());
	});

	natives.addEventListener("fetch", (nativeEvent) => {
		const native = nativeEvent as FetchEvent;
		const {request} = native;
		const url = new URL(request.url);
		// A page's requests to other origins come here too. A server never sees
		// them, so an app would answer them wrongly.
		if (url.origin !== location.origin) return;
		if (development && url.pathname.startsWith(DEV_PATH)) return;

		// Browsers only send requests to an active worker. This one was
		// installed and activated before the browser last restarted it, and the
		// app's handlers for those events must not run again.
		if (worker.state === "parsed") worker._setState("activated");

		const waitUntil = (promise: Promise<unknown>) => native.waitUntil(promise);
		const response = dispatch(registration, {request, waitUntil, native}, 0);
		// Without respondWith() the browser goes to the network itself
		if (!response) return;
		native.respondWith(
			response
				.then((result) => toBrowserResponse(result, request, development))
				.catch((error) => toErrorResponse(error, development)),
		);
	});

	loadApp();
}
