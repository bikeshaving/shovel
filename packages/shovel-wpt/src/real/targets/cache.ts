/** Shovel's cache storage, as `self.caches`. */

import {Cache, CustomCacheStorage} from "../../../../cache/src/index.js";
import {MemoryCache} from "../../../../cache/src/memory.js";
import {expose} from "../expose.js";

export async function install(_backendName: string): Promise<void> {
	// The package's classes, under the names the platform gives them
	expose("Cache", Cache);
	expose("CacheStorage", CustomCacheStorage);
	expose("caches", new CustomCacheStorage((name) => new MemoryCache(name)));
}
