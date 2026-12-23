/**
 * @b9g/platform-web - Browser Service Worker platform adapter for Shovel
 *
 * Builds a Shovel app into a script that runs as a real browser Service
 * Worker, to be hosted as static files.
 */

import type {
	PlatformDefaults,
	EntryPoints,
	ESBuildConfig,
	DevServerOptions,
	DevServer,
} from "@b9g/platform/module";
import * as platform from "./platform.js";

/**
 * The functions of ./platform.ts as a class, for consistency with the other
 * platform packages. The Shovel CLI uses the functions.
 */
export class WebPlatform {
	readonly name: string;

	constructor() {
		this.name = platform.name;
	}

	/** Get entry points for bundling */
	getEntryPoints(
		userEntryPath: string,
		mode: "development" | "production",
	): EntryPoints {
		return platform.getEntryPoints(userEntryPath, mode);
	}

	/** Get esbuild configuration for a browser Service Worker */
	getESBuildConfig(): ESBuildConfig {
		return platform.getESBuildConfig();
	}

	/** Get platform defaults for config generation */
	getDefaults(): PlatformDefaults {
		return platform.getDefaults();
	}

	/** Create a dev server that serves the worker to a browser */
	async createDevServer(options: DevServerOptions): Promise<DevServer> {
		return platform.createDevServer(options);
	}
}

export default WebPlatform;
