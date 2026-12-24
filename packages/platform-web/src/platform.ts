/**
 * Web Platform Module
 *
 * Build-time and dev-time functions for browser Service Workers.
 * Runtime functions are in ./runtime.ts
 */

import type {
	EntryPoints,
	ESBuildConfig,
	PlatformDefaults,
	DevServerOptions,
	DevServer,
} from "@b9g/platform/module";

// ============================================================================
// PLATFORM IDENTITY
// ============================================================================

export const name = "web";

// ============================================================================
// BUILD-TIME FUNCTIONS
// ============================================================================

/**
 * Get entry points for bundling.
 *
 * The web platform produces a single Service Worker file. The entry loads the
 * app with require(), which esbuild turns into a synchronous call: the app has
 * to add its event listeners while the worker's script is first evaluated.
 * `import` would run the app before startServiceWorker() has set up its
 * globals, and `import()` would run it too late.
 */
export function getEntryPoints(
	userEntryPath: string,
	mode: "development" | "production",
): EntryPoints {
	return {
		worker: `// Browser Service Worker Entry
import {config} from "shovel:config";
import assets from "shovel:assets";
import {startServiceWorker} from "@b9g/platform-web/runtime";

startServiceWorker({
	config,
	assets,
	development: ${mode === "development"},
	loadApp: () => {
		require(${JSON.stringify(userEntryPath)});
	},
});
`,
	};
}

/**
 * Get ESBuild configuration for browser Service Workers.
 *
 * Nothing is external, since a worker has no modules to load at runtime.
 * The output is a classic script, which every browser accepts as a worker, and
 * esbuild refuses to build one that needs top-level await.
 */
export function getESBuildConfig(): ESBuildConfig {
	return {
		platform: "browser",
		format: "iife",
		conditions: ["worker", "browser"],
		external: [],
		define: {
			// A browser has no environment. Values are not baked in from the
			// build's own, because the bundle is public.
			"process.env": "{}",
			"import.meta.env": "{}",
		},
		alias: {
			"@b9g/async-context": "@b9g/platform-web/async-context-stub",
		},
	};
}

/**
 * Get platform defaults for config generation.
 *
 * These become static imports in the bundled config.
 */
export function getDefaults(): PlatformDefaults {
	return {
		caches: {
			"*": {
				module: "@b9g/platform-web/caches",
				export: "WebNativeCache",
			},
		},
		directories: {
			public: {
				module: "@b9g/platform-web/directories",
				export: "WebCacheDirectory",
			},
		},
	};
}

// ============================================================================
// DEV-TIME FUNCTIONS
// ============================================================================

/**
 * Create a dev server for browser Service Workers.
 *
 * Dynamically imports the Node.js HTTP server to keep it out of browser bundles.
 */
export async function createDevServer(
	options: DevServerOptions,
): Promise<DevServer> {
	const {createWebDevServer} = await import("./dev-server.js");
	return createWebDevServer(options);
}
