/**
 * The cache that holds the build's static assets.
 *
 * Each build has its own cache, named after the content of its asset manifest,
 * so installing a new build does not touch the files that the running one
 * still serves. The name includes the registration's scope because every
 * worker on an origin shares one CacheStorage.
 */

import {getAssetsManifest} from "@b9g/assets/manifest";
import {natives} from "./natives.js";

const PREFIX = "shovel-assets:";

/** Whether a cache belongs to Shovel rather than to the app */
export function isAssetCacheName(name: string): boolean {
	return name.startsWith(PREFIX);
}

function getScopePrefix(): string {
	return `${PREFIX}${natives.registration?.scope ?? "/"}:`;
}

/** Same-origin assets in the manifest: URL path to content hash */
function getAssets(): Map<string, string> {
	const assets = new Map<string, string>();
	for (const entry of Object.values(getAssetsManifest()?.assets ?? {})) {
		// An asset on another origin, such as a CDN, never reaches the app
		if (entry?.url?.startsWith("/") && !entry.url.startsWith("//")) {
			assets.set(entry.url, entry.hash ?? "");
		}
	}
	return assets;
}

/** FNV-1a. It names caches, so it only has to differ between builds. */
function hashString(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	}
	return hash.toString(36);
}

export function getAssetCacheName(): string {
	const lines = [...getAssets()].map(([url, hash]) => `${url} ${hash}`);
	return getScopePrefix() + hashString(lines.sort().join("\n"));
}

function openAssetCache(): Promise<Cache> {
	if (!natives.caches) {
		throw new DOMException(
			"The Cache API is not available",
			"NotSupportedError",
		);
	}
	return natives.caches.open(getAssetCacheName());
}

/** "?" and "#" are legal in a file name but would end the URL's path */
function toRequestURL(path: string): string {
	return path.replace(/[?#]/g, (char) => encodeURIComponent(char));
}

async function fetchAsset(cache: Cache, path: string): Promise<void> {
	const url = toRequestURL(path);
	// Revalidate, since a name without a hash can be stale in the HTTP cache
	const response = await natives.fetch!(url, {cache: "no-cache"});
	if (!response.ok) {
		throw new TypeError(
			`Could not load the asset ${path}: ${response.status} ${response.statusText}`,
		);
	}
	await cache.put(url, response);
}

/** Fetch every asset of this build. Rejects if any of them is missing. */
export async function precacheAssets(): Promise<void> {
	const paths = [...getAssets().keys()];
	if (paths.length === 0) return;
	const cache = await openAssetCache();
	await Promise.all(
		paths.map(async (path) => {
			const found = await cache.match(toRequestURL(path), {ignoreVary: true});
			if (!found) await fetchAsset(cache, path);
		}),
	);
}

/** Delete the asset caches of earlier builds with the same scope */
export async function deleteStaleAssetCaches(): Promise<void> {
	if (!natives.caches) return;
	const prefix = getScopePrefix();
	const current = getAssetCacheName();
	for (const name of await natives.caches.keys()) {
		if (name.startsWith(prefix) && name !== current) {
			await natives.caches.delete(name);
		}
	}
}

/**
 * Read an asset of this build. One that is missing from the cache, for
 * example because the user cleared it, is fetched again.
 */
export async function readAsset(path: string): Promise<Response | undefined> {
	const cache = await openAssetCache();
	const url = toRequestURL(path);
	const found = await cache.match(url, {ignoreVary: true});
	if (found || !getAssets().has(path)) return found;
	await fetchAsset(cache, path);
	return cache.match(url, {ignoreVary: true});
}
