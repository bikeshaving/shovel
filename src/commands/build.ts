/**
 * Production build system for Shovel apps
 * Creates self-contained, directly executable production builds
 */
import {resolve, join, dirname, basename, relative} from "path";
import {getLogger} from "@logtape/logtape";
import {resolvePlatform} from "@b9g/platform";
import {readdir, readFile, realpath, writeFile} from "fs/promises";
import type * as ESBuild from "esbuild";

import {ServerBundler} from "../utils/bundler.js";
import {
	computeDesired,
	findWranglerConfig,
	syncWranglerConfig,
	usesAssetsDirectory,
} from "../utils/wrangler.js";
import {findProjectRoot, findWorkspaceRoot} from "../utils/project.js";
import {loadPlatformModule} from "../utils/platform.js";
import type {ProcessedShovelConfig} from "../utils/config.js";
import type {PlatformModule, DevServer} from "@b9g/platform/module";

const logger = getLogger(["shovel", "build"]);

/**
 * Format bytes to human readable string
 */
function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Log bundle sizes from metafile
 */
function logBundleSizes(metafile: ESBuild.Metafile): void {
	const outputs: {name: string; bytes: number}[] = [];

	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (!outputPath.endsWith(".js")) continue;
		outputs.push({
			name: basename(outputPath),
			bytes: output.bytes,
		});
	}

	// Sort by size descending
	outputs.sort((a, b) => b.bytes - a.bytes);

	const total = outputs.reduce((sum, o) => sum + o.bytes, 0);

	for (const output of outputs) {
		logger.info("{name}: {size}", {
			name: output.name,
			size: formatBytes(output.bytes),
		});
	}
	logger.info("Total: {size}", {size: formatBytes(total)});
	logger.info("(set shovel.build log level to debug for breakdown)");

	// Log detailed breakdown at debug level
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (!outputPath.endsWith(".js")) continue;

		// Collect inputs by category
		const nodeModules: {path: string; bytes: number}[] = [];
		const sourceFiles: {path: string; bytes: number}[] = [];

		for (const [inputPath, input] of Object.entries(output.inputs)) {
			if (inputPath.includes("node_modules")) {
				nodeModules.push({path: inputPath, bytes: input.bytesInOutput});
			} else if (
				!inputPath.startsWith("<") &&
				!inputPath.startsWith("shovel:")
			) {
				sourceFiles.push({path: inputPath, bytes: input.bytesInOutput});
			}
		}

		// Sort by size and show top contributors
		nodeModules.sort((a, b) => b.bytes - a.bytes);
		const topDeps = nodeModules.slice(0, 5);

		if (topDeps.length > 0) {
			logger.debug("{output} top dependencies:", {
				output: basename(outputPath),
			});
			for (const dep of topDeps) {
				logger.debug("  {path}: {size}", {
					path: dep.path,
					size: formatBytes(dep.bytes),
				});
			}
		}
	}
}

/**
 * Build result returned to callers
 */
export interface BuildResult {
	/** Platform module (for running lifecycle) */
	platformModule: PlatformModule;
	/** Path to worker entry point */
	workerPath: string | undefined;
}

/**
 * Build ServiceWorker app for production deployment
 * Uses the unified ServerBundler for consistent build output across all commands
 */
export async function buildForProduction({
	entrypoint,
	outDir,
	platform = "node",
	userBuildConfig,
	lifecycle,
}: {
	entrypoint: string;
	outDir: string;
	platform?: string;
	userBuildConfig?: ProcessedShovelConfig["build"];
	lifecycle?: {stage: "install" | "activate"};
}): Promise<BuildResult> {
	const entryPath = resolve(entrypoint);
	const outputDir = resolve(outDir);
	const serverDir = join(outputDir, "server");
	const projectRoot = findProjectRoot(dirname(entryPath));

	logger.debug("Entry:", {entryPath});
	logger.debug("Output:", {outputDir});
	logger.debug("Target platform:", {platform});
	logger.debug("Project root:", {projectRoot});

	// Load platform module (functions, not class)
	const platformModule = await loadPlatformModule(platform);
	const platformESBuildConfig = platformModule.getESBuildConfig();

	// Build using the unified bundler
	const bundler = new ServerBundler({
		entrypoint,
		outDir,
		platformModule,
		platformESBuildConfig,
		userBuildConfig,
		lifecycle,
	});

	const {success, outputs, metafile} = await bundler.build();
	if (!success) {
		throw new Error("Build failed");
	}

	// Generate package.json for self-contained deployment
	await generatePackageJSON({serverDir, platform, entryPath});

	logger.debug("Built app to", {outputDir});
	logger.debug("Server files", {dir: serverDir});
	logger.debug("Public files", {dir: join(outputDir, "public")});

	// Log bundle sizes
	if (metafile) {
		logBundleSizes(metafile);
	}

	// Report the main entry point (supervisor for Node/Bun, worker for Cloudflare and web)
	logger.info("Build complete: {path}", {
		path: outputs.supervisor || outputs.worker,
	});

	return {
		platformModule,
		workerPath: outputs.worker,
	};
}

/**
 * Generate or copy package.json to output directory for self-contained deployment
 */
async function generatePackageJSON({
	serverDir,
	platform,
	entryPath,
}: {
	serverDir: string;
	platform: string;
	entryPath: string;
}) {
	// Look for package.json in the same directory as the entrypoint, not cwd
	const entryDir = dirname(entryPath);
	const sourcePackageJsonPath = resolve(entryDir, "package.json");

	try {
		// First try to copy existing package.json from source directory
		const packageJSONContent = await readFile(sourcePackageJsonPath, "utf8");

		// Validate package.json is valid JSON
		try {
			JSON.parse(packageJSONContent);
		} catch (parseError) {
			throw new Error(`Invalid package.json format: ${parseError}`);
		}

		await writeFile(
			join(serverDir, "package.json"),
			packageJSONContent,
			"utf8",
		);
		logger.info("Copied package.json from source");
	} catch (error) {
		// If no package.json exists in source, generate one for executable builds
		logger.debug("Could not copy package.json: {error}", {error});

		try {
			const generatedPackageJson =
				await generateExecutablePackageJSON(platform);
			await writeFile(
				join(serverDir, "package.json"),
				JSON.stringify(generatedPackageJson, null, 2),
				"utf8",
			);
			logger.info("Generated package.json for {platform}", {platform});
		} catch (generateError) {
			logger.debug("Could not generate package.json: {error}", {
				error: generateError,
			});
			// Don't fail the build if package.json generation fails
		}
	}
}

/**
 * Generate a minimal package.json for executable builds
 */
async function generateExecutablePackageJSON(platform: string) {
	const packageJSON: {
		name: string;
		version: string;
		type: string;
		private: boolean;
		dependencies: Record<string, string>;
	} = {
		name: "shovel-executable",
		version: "1.0.0",
		type: "module",
		private: true,
		dependencies: {},
	};

	// Check if we're in a workspace environment
	const isWorkspaceEnvironment = findWorkspaceRoot() !== null;

	if (isWorkspaceEnvironment) {
		// In workspace environment (like tests), create empty dependencies
		// since workspace packages can't be installed via npm
		// The bundler will handle all necessary dependencies
		packageJSON.dependencies = {};
	} else {
		// In production/published environment, add platform dependencies
		switch (platform) {
			case "node":
				packageJSON.dependencies["@b9g/platform-node"] = "^0.1.0";
				break;
			case "bun":
				packageJSON.dependencies["@b9g/platform-bun"] = "^0.1.0";
				break;
			case "cloudflare":
				packageJSON.dependencies["@b9g/platform-cloudflare"] = "^0.1.0";
				break;
			case "web":
				packageJSON.dependencies["@b9g/platform-web"] = "^0.1.0";
				break;
			default:
				// Generic platform dependencies
				packageJSON.dependencies["@b9g/platform"] = "^0.1.0";
		}

		// Add core dependencies needed for runtime
		packageJSON.dependencies["@b9g/cache"] = "^0.1.0";
		packageJSON.dependencies["@b9g/filesystem"] = "^0.1.0";
	}

	return packageJSON;
}

/**
 * Compare wrangler config with the build output and log what's missing,
 * writing it with `save`.
 */
async function reportWranglerConfig({
	projectRoot,
	outDir,
	platformModule,
	config,
	save,
}: {
	projectRoot: string;
	outDir: string;
	platformModule: PlatformModule;
	config: ProcessedShovelConfig;
	save: boolean;
}): Promise<void> {
	const userDirectories = config.directories ?? {};
	const publicFiles = await readdir(join(outDir, "public"));
	const configPath = findWranglerConfig(projectRoot);
	const result = syncWranglerConfig({
		projectRoot,
		configPath,
		desired: computeDesired({
			configDir: configPath ? dirname(configPath) : projectRoot,
			outDir,
			assetsDirectory: usesAssetsDirectory(
				platformModule.getDefaults().directories ?? {},
				userDirectories,
			),
			// The platform always maps "public" to ASSETS, which says nothing
			// about whether this worker has any assets.
			assetsRequired:
				publicFiles.length > 0 || usesAssetsDirectory({}, userDirectories),
		}),
		save,
	});

	const additions = result.actions.filter((a) => a.kind === "add");
	const notices = result.actions.filter((a) => a.kind === "notice");
	const configName = relative(projectRoot, result.path);

	if (result.wrote) {
		logger.info(
			result.created
				? "Created {config}"
				: "Updated {config} with {count} setting(s)",
			{config: configName, count: additions.length},
		);
		for (const action of additions) {
			logger.info("  + {change}", {change: action.description});
		}
	} else if (additions.length > 0) {
		if (result.created && !result.blocked) {
			logger.warn(
				"No wrangler config found. Run with --save to create {config}:",
				{config: configName},
			);
		} else if (result.blocked) {
			logger.warn(
				"{config} is missing settings this build needs. --save can't add them because {reason}; add them yourself:",
				{config: configName, reason: result.blocked},
			);
		} else {
			logger.warn(
				"{config} is missing settings this build needs (--save to apply):",
				{config: configName},
			);
		}
		for (const action of additions) {
			logger.warn("  + {change}", {change: action.description});
		}
	}
	for (const action of notices) {
		logger.warn("{config}: {notice}", {
			config: configName,
			notice: action.description,
		});
	}
}

/**
 * CLI command wrapper for buildForProduction
 */
export async function buildCommand(
	entrypoint: string,
	options: {platform?: string; lifecycle?: boolean | string; save?: boolean},
	config: ProcessedShovelConfig,
) {
	// Use same platform resolution as develop command
	const platform = resolvePlatform({...options, config});

	// Determine lifecycle stage if --lifecycle is provided
	let lifecycleOption: {stage: "install" | "activate"} | undefined;
	if (options.lifecycle) {
		const stage =
			typeof options.lifecycle === "string" ? options.lifecycle : "activate";
		if (stage !== "install" && stage !== "activate") {
			throw new Error(
				`Invalid lifecycle stage: ${stage}. Must be "install" or "activate".`,
			);
		}
		if (platform === "web") {
			throw new Error(
				"--lifecycle is not supported on the web platform: " +
					"the browser runs install and activate when it installs the worker.",
			);
		}
		lifecycleOption = {stage};
	}

	const {platformModule, workerPath} = await buildForProduction({
		entrypoint,
		outDir: "dist",
		platform,
		userBuildConfig: config.build,
		lifecycle: lifecycleOption,
	});

	// Cloudflare deploys read wrangler config; keep it in step with the build
	// output. Missing keys are reported (or written with --save); values the
	// user set are never changed.
	if (platform === "cloudflare") {
		await reportWranglerConfig({
			// cwd, and so outDir, has its symlinks resolved; an absolute
			// entrypoint may not.
			projectRoot: await realpath(
				findProjectRoot(dirname(resolve(entrypoint))),
			),
			outDir: resolve("dist"),
			platformModule,
			config,
			save: Boolean(options.save),
		});
	} else if (options.save) {
		logger.warn(
			"--save only applies to the cloudflare platform; nothing to save for {platform}",
			{platform},
		);
	}

	// Run lifecycle if requested
	// --lifecycle [stage] runs the ServiceWorker lifecycle
	// - --lifecycle or --lifecycle activate: runs install + activate (default)
	// - --lifecycle install: runs install only
	if (lifecycleOption) {
		if (!workerPath) {
			throw new Error("No worker entry point found in build outputs");
		}

		const lifecycleStart = performance.now();
		logger.info("Running ServiceWorker lifecycle: {stage}", {
			stage: lifecycleOption.stage,
		});

		// Create a dev server to run the lifecycle
		// This spawns a worker that runs the lifecycle and exits
		let devServer: DevServer | undefined;
		try {
			devServer = await platformModule.createDevServer({
				port: 0, // Use any available port
				host: "localhost",
				workerPath,
				workers: 1,
			});

			// Worker runs lifecycle at startup and signals ready when done
			// For lifecycle-only mode, the worker exits after lifecycle completes

			const lifecycleElapsed = Math.round(performance.now() - lifecycleStart);
			logger.info("Lifecycle complete in {elapsed}ms", {
				elapsed: lifecycleElapsed,
			});
		} finally {
			if (devServer) {
				await devServer.close();
			}
		}
	}
}
