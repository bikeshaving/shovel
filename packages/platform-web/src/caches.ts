/**
 * Caches backed by the browser's own Cache API.
 */

import {CustomCacheStorage, type CacheFactory} from "@b9g/cache";
import {isAssetCacheName} from "./internal/asset-cache.js";
import {natives} from "./internal/natives.js";

/**
 * A named cache in the browser's CacheStorage.
 *
 * It uses the CacheStorage captured before Shovel replaces `self.caches`:
 * the replacement opens caches through this class.
 */
export class WebNativeCache implements Cache {
	#name: string;
	#cache: Promise<Cache> | null;

	constructor(name: string, _options?: Record<string, unknown>) {
		this.#name = name;
		this.#cache = null;
	}

	#open(): Promise<Cache> {
		if (!natives.caches) {
			return Promise.reject(
				new DOMException("The Cache API is not available", "NotSupportedError"),
			);
		}
		if (!this.#cache) {
			this.#cache = natives.caches.open(this.#name);
			// Do not keep a failure: a full disk can have space again later
			this.#cache.catch(() => {
				this.#cache = null;
			});
		}
		return this.#cache;
	}

	async add(request: RequestInfo | URL): Promise<void> {
		await this.addAll([request]);
	}

	/**
	 * Uses the global fetch rather than the native addAll(), so that a relative
	 * URL is answered by the app, as on other platforms. Nothing is stored
	 * unless every request succeeds.
	 */
	async addAll(requests: Iterable<RequestInfo | URL>): Promise<void> {
		const cache = await this.#open();
		const entries = await Promise.all(
			[...requests].map(async (request) => {
				const response = await fetch(request);
				if (!response.ok) {
					const url = request instanceof Request ? request.url : request;
					throw new TypeError(
						`Could not cache ${url}: ${response.status} ${response.statusText}`,
					);
				}
				return [request, response] as const;
			}),
		);
		for (const [request, response] of entries) {
			await cache.put(request, response);
		}
	}

	async delete(
		request: RequestInfo | URL,
		options?: CacheQueryOptions,
	): Promise<boolean> {
		return (await this.#open()).delete(request, options);
	}

	async keys(
		request?: RequestInfo | URL,
		options?: CacheQueryOptions,
	): Promise<readonly Request[]> {
		return (await this.#open()).keys(request, options);
	}

	async match(
		request: RequestInfo | URL,
		options?: CacheQueryOptions,
	): Promise<Response | undefined> {
		return (await this.#open()).match(request, options);
	}

	async matchAll(
		request?: RequestInfo | URL,
		options?: CacheQueryOptions,
	): Promise<readonly Response[]> {
		return (await this.#open()).matchAll(request, options);
	}

	async put(request: RequestInfo | URL, response: Response): Promise<void> {
		return (await this.#open()).put(request, response);
	}
}

/**
 * `self.caches` in a browser Service Worker.
 *
 * CustomCacheStorage only knows the caches opened since the worker started,
 * and the browser stops and restarts a worker all the time. This also looks at
 * the caches the browser has kept, so that for example an activate handler can
 * delete those of an earlier version. Shovel's own asset caches are hidden, or
 * such a handler would delete them too.
 */
export class WebCacheStorage extends CustomCacheStorage {
	constructor(factory: CacheFactory) {
		super(factory);
	}

	async #nativeNames(): Promise<string[]> {
		const names = (await natives.caches?.keys()) ?? [];
		return names.filter((name) => !isAssetCacheName(name));
	}

	override async match(
		request: RequestInfo | URL,
		options?: MultiCacheQueryOptions,
	): Promise<Response | undefined> {
		const {cacheName, ...query} = options ?? {};
		if (cacheName !== undefined) {
			if (!(await this.has(cacheName))) return undefined;
			return (await this.open(cacheName)).match(request, query);
		}
		const response = await super.match(request as Request, query);
		if (response) return response;
		for (const name of await this.#nativeNames()) {
			const cache = await natives.caches!.open(name);
			const found = await cache.match(request, query);
			if (found) return found;
		}
		return undefined;
	}

	override async has(name: string): Promise<boolean> {
		return (await this.keys()).includes(name);
	}

	override async delete(name: string): Promise<boolean> {
		const opened = await super.delete(name);
		const stored =
			!isAssetCacheName(name) && (await natives.caches?.delete(name));
		return opened || !!stored;
	}

	override async keys(): Promise<string[]> {
		const names = [...(await this.#nativeNames()), ...(await super.keys())];
		return [...new Set(names)];
	}
}

export default WebNativeCache;
