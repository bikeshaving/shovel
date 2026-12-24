import {
	test,
	expect,
	describe,
	beforeAll,
	beforeEach,
	afterAll,
} from "bun:test";
import {setAssetsManifest} from "@b9g/assets/manifest";
import {
	fake,
	install,
	makeManifest,
	reset,
	restore,
	ORIGIN,
} from "./fake-worker.js";

let directories: typeof import("../src/directories.js");
let assetCache: typeof import("../src/internal/asset-cache.js");

const FILES = {
	"/favicon.ico": "h1",
	"/assets/app.js": "h2",
	"/assets/img/what?.png": "h3",
	"https://cdn.example/x.js": "h4",
};

beforeAll(async () => {
	install();
	directories = await import("../src/directories.js");
	assetCache = await import("../src/internal/asset-cache.js");
});

beforeEach(() => {
	reset();
	setAssetsManifest(makeManifest(FILES));
	for (const path of ["/favicon.ico", "/assets/app.js"]) {
		fake.network.set(
			ORIGIN + path,
			() =>
				new Response(path, {
					headers: {
						"Content-Type": "text/x-test",
						"Last-Modified": "Wed, 01 Jul 2026 00:00:00 GMT",
					},
				}),
		);
	}
	fake.network.set(
		`${ORIGIN}/assets/img/what%3F.png`,
		() => new Response("png"),
	);
});

afterAll(() => {
	setAssetsManifest(null);
	restore();
});

async function rejectionName(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "resolved",
		(error) => error.name,
	);
}

describe("WebCacheDirectory", () => {
	test("lists the files and directories of the build", async () => {
		const root = new directories.WebCacheDirectory("public");
		const kinds: Record<string, string> = {};
		for await (const [name, handle] of root) kinds[name] = handle.kind;
		expect(kinds).toEqual({"favicon.ico": "file", assets: "directory"});

		const assets = await root.getDirectoryHandle("assets");
		const names: string[] = [];
		for await (const [name] of assets as any) names.push(name);
		expect(names).toEqual(["app.js", "img"]);
	});

	test("reads a precached file without the network", async () => {
		await assetCache.precacheAssets();
		fake.requests.length = 0;
		const root = new directories.WebCacheDirectory("public");
		const assets = await root.getDirectoryHandle("assets");
		const file = await (await assets.getFileHandle("app.js")).getFile();
		expect(await file.text()).toBe("/assets/app.js");
		expect(file.name).toBe("app.js");
		expect(file.type).toBe("text/x-test");
		expect(file.lastModified).toBe(Date.UTC(2026, 6, 1));
		expect(fake.requests).toEqual([]);
	});

	test("fetches a file whose cache was cleared, and keeps it", async () => {
		const root = new directories.WebCacheDirectory("public");
		const handle = await root.getFileHandle("favicon.ico");
		await handle.getFile();
		expect(await (await handle.getFile()).text()).toBe("/favicon.ico");
		expect(fake.requests).toEqual([`${ORIGIN}/favicon.ico`]);
	});

	test("reads a name that is not a valid URL path", async () => {
		const image = new directories.WebCacheDirectory("public", {
			path: "assets/img",
		});
		expect(image.name).toBe("img");
		const handle = await image.getFileHandle("what?.png");
		expect(await (await handle.getFile()).text()).toBe("png");
	});

	test("rejects what is missing, mistyped, invalid or a write", async () => {
		const root = new directories.WebCacheDirectory("public");
		const names = await Promise.all(
			[
				root.getFileHandle("missing"),
				root.getDirectoryHandle("missing"),
				root.getFileHandle("assets"),
				root.getDirectoryHandle("favicon.ico"),
				root.getFileHandle(".."),
				root.getFileHandle("assets/app.js"),
				root.getFileHandle("new", {create: true}),
				root.removeEntry("favicon.ico"),
				(await root.getFileHandle("favicon.ico")).createWritable(),
			].map(rejectionName),
		);
		expect(names).toEqual([
			"NotFoundError",
			"NotFoundError",
			"TypeMismatchError",
			"TypeMismatchError",
			"TypeError",
			"TypeError",
			"NotAllowedError",
			"NotAllowedError",
			"NotAllowedError",
		]);
	});

	test("resolve() and isSameEntry()", async () => {
		const root = new directories.WebCacheDirectory("public");
		const assets = await root.getDirectoryHandle("assets");
		const file = await assets.getFileHandle("app.js");
		expect(await root.resolve(file)).toEqual(["assets", "app.js"]);
		expect(await root.resolve(root)).toEqual([]);
		expect(await assets.resolve(root)).toBeNull();
		expect(await file.isSameEntry(await assets.getFileHandle("app.js"))).toBe(
			true,
		);
		expect(await assets.isSameEntry(root)).toBe(false);
	});
});

describe("asset cache", () => {
	test("is named after the content of the build", () => {
		const name = assetCache.getAssetCacheName();
		expect(name).toStartWith(`shovel-assets:${ORIGIN}/:`);
		setAssetsManifest(makeManifest({...FILES, "/favicon.ico": "changed"}));
		expect(assetCache.getAssetCacheName()).not.toBe(name);
		setAssetsManifest(
			makeManifest(Object.fromEntries(Object.entries(FILES).reverse())),
		);
		expect(assetCache.getAssetCacheName()).toBe(name);
	});

	test("skips other origins, and files it already has", async () => {
		await assetCache.precacheAssets();
		expect(fake.requests).toHaveLength(3);
		expect(fake.requests.some((url) => url.includes("cdn"))).toBe(false);
		await assetCache.precacheAssets();
		expect(fake.requests).toHaveLength(3);
	});

	test("precaching fails if a file is missing", async () => {
		fake.network.delete(`${ORIGIN}/favicon.ico`);
		await expect(assetCache.precacheAssets()).rejects.toThrow(
			"/favicon.ico: 404",
		);
	});

	test("only earlier builds with the same scope are deleted", async () => {
		await assetCache.precacheAssets();
		const kept = [
			assetCache.getAssetCacheName(),
			`shovel-assets:${ORIGIN}/other/:abc`,
			"app",
		];
		for (const name of [...kept, `shovel-assets:${ORIGIN}/:old`]) {
			await fake.caches.open(name);
		}
		await assetCache.deleteStaleAssetCaches();
		expect([...fake.caches.stored.keys()].sort()).toEqual(kept.sort());
	});
});
