import * as FS from "fs/promises";
import {join} from "path";
import * as VM from "vm";
import {test, expect} from "bun:test";
import * as ESBuild from "esbuild";
import {buildForProduction} from "../src/commands/build.js";
import {copyFixtureToTemp, fileExists} from "./utils.js";

/**
 * Builds for the web platform, whose output is a browser Service Worker.
 * packages/platform-web/test/e2e runs the same fixture in a real browser.
 */

const TIMEOUT = 10000;

async function build(fixture, options = {}) {
	await buildForProduction({
		entrypoint: join(fixture.src, "app.js"),
		outDir: fixture.dist,
		platform: "web",
		...options,
	});
	return FS.readFile(join(fixture.dist, "server", "worker.js"), "utf8");
}

/**
 * Evaluate a script as a browser evaluates a classic worker, and return the
 * event types that have a native listener as soon as it is done.
 */
function evaluate(script) {
	const types = [];
	const scope = new EventTarget();
	const sandbox = VM.createContext({
		console,
		Event,
		EventTarget,
		Request,
		Response,
		Headers,
		URL,
		URLPattern: globalThis.URLPattern,
		TextEncoder,
		TextDecoder,
		TransformStream,
		ReadableStream,
		WritableStream,
		DOMException,
		File,
		Blob,
		setTimeout,
		clearTimeout,
		queueMicrotask,
		fetch: () => Promise.reject(new Error("no network")),
		skipWaiting: async () => {},
		addEventListener(type, listener) {
			types.push(type);
			scope.addEventListener(type, listener);
		},
	});
	// Getters without setters, as in a browser
	VM.runInContext(
		`for (const [key, value] of Object.entries({
			self: globalThis,
			location: {origin: "http://localhost", href: "http://localhost/sw.js"},
			registration: {scope: "http://localhost/"},
			clients: {claim: async () => {}},
			caches: {},
			indexedDB: {},
			cookieStore: {},
		})) {
			Object.defineProperty(globalThis, key, {get: () => value, configurable: true});
		}`,
		sandbox,
	);
	VM.runInContext(script, sandbox);
	return types;
}

test(
	"web build - one classic script, with no imports or top-level await",
	async () => {
		const fixture = await copyFixtureToTemp("web-app");
		try {
			const script = await build(fixture);
			// A classic script can't contain either, so parsing it is the check
			expect(() => new VM.Script(script)).not.toThrow();
			// esbuild refuses to convert top-level await to this format
			await ESBuild.transform(script, {format: "iife"});

			expect(script.startsWith('"use strict";')).toBe(true);
			expect(script).not.toContain("async_hooks");
			expect(script).not.toContain("__SHOVEL_ASSETS_MANIFEST_PLACEHOLDER__");

			const manifest = JSON.parse(
				await FS.readFile(join(fixture.dist, "server", "assets.json"), "utf8"),
			);
			const [asset] = Object.values(manifest.assets);
			expect(script).toContain(asset.url);
			expect(await fileExists(join(fixture.dist, "public", asset.url))).toBe(
				true,
			);
		} finally {
			await fixture.cleanup();
		}
	},
	TIMEOUT,
);

test(
	"web build - registers its handlers while the script is evaluated",
	async () => {
		const fixture = await copyFixtureToTemp("web-app");
		try {
			const types = evaluate(await build(fixture));
			// "message" is the app's own listener
			expect(types.sort()).toEqual(["activate", "fetch", "install", "message"]);
		} finally {
			await fixture.cleanup();
		}
	},
	TIMEOUT,
);

test(
	"web build - minified output registers its handlers too",
	async () => {
		const fixture = await copyFixtureToTemp("web-app");
		try {
			const script = await build(fixture, {userBuildConfig: {minify: true}});
			expect(evaluate(script).sort()).toEqual([
				"activate",
				"fetch",
				"install",
				"message",
			]);
		} finally {
			await fixture.cleanup();
		}
	},
	TIMEOUT,
);

test(
	"web build - top-level await in the app fails with an explanation",
	async () => {
		const fixture = await copyFixtureToTemp("web-top-level-await");
		try {
			const error = await build(fixture).then(
				() => null,
				(e) => e,
			);
			expect(error).not.toBeNull();
			expect(error.message).toContain(
				'The "web" platform does not support top-level await',
			);
			// Where it is
			expect(error.message).toContain("greeting.js:1");
			expect(await fileExists(join(fixture.dist, "server", "worker.js"))).toBe(
				false,
			);
		} finally {
			await fixture.cleanup();
		}
	},
	TIMEOUT,
);

test(
	"web build - environment variables of the build are not baked in",
	async () => {
		const fixture = await copyFixtureToTemp("web-app");
		import.meta.env.WEB_BUILD_SECRET = "do-not-publish";
		try {
			await FS.appendFile(
				join(fixture.src, "app.js"),
				"\nself.secret = process.env.WEB_BUILD_SECRET;\n",
			);
			expect(await build(fixture)).not.toContain("do-not-publish");
		} finally {
			delete import.meta.env.WEB_BUILD_SECRET;
			await fixture.cleanup();
		}
	},
	TIMEOUT,
);
