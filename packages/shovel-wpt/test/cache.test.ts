/**
 * Runs the hand-written cache contract tests against MemoryCache. The Web
 * Platform Tests themselves run from cache-wpt.test.ts.
 */

import {runCacheTests} from "../src/runners/cache.js";
import {MemoryCache} from "../../cache/src/memory.js";

// Run the contract tests against MemoryCache
runCacheTests("MemoryCache", {
	createCache: (name) => new MemoryCache(name),
	cleanup: async () => {
		// MemoryCache doesn't need cleanup - each test gets fresh instance
	},
});
