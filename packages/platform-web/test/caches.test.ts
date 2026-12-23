import {
	test,
	expect,
	describe,
	beforeAll,
	beforeEach,
	afterAll,
} from "bun:test";
import {fake, install, reset, restore, ORIGIN} from "./fake-worker.js";

let module: typeof import("../src/caches.js");

beforeAll(async () => {
	install();
	module = await import("../src/caches.js");
});
beforeEach(reset);
afterAll(restore);

describe("WebNativeCache", () => {
	test("reads and writes the browser's cache of that name", async () => {
		const cache = new module.WebNativeCache("pages");
		await cache.put("/a", new Response("a"));
		expect(await (await cache.match("/a"))!.text()).toBe("a");
		expect((await cache.keys()).map((r) => r.url)).toEqual([`${ORIGIN}/a`]);
		expect([...fake.caches.stored.keys()]).toEqual(["pages"]);
		expect(await cache.delete("/a")).toBe(true);
		expect(await cache.match("/a")).toBeUndefined();
	});

	test("a failure to open is not remembered", async () => {
		const cache = new module.WebNativeCache("pages");
		fake.caches.error = new Error("quota");
		await expect(cache.match("/a")).rejects.toThrow("quota");
		fake.caches.error = null;
		expect(await cache.match("/a")).toBeUndefined();
	});

	test("addAll() uses the global fetch, and stores all or nothing", async () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			value: async (url: string) =>
				new Response(`app ${url}`, {status: url === "/bad" ? 500 : 200}),
		});
		try {
			const cache = new module.WebNativeCache("pages");
			await expect(cache.addAll(["/a", "/bad"])).rejects.toThrow("/bad: 500");
			expect(await cache.keys()).toHaveLength(0);
			await cache.addAll(["/a", "/b"]);
			await cache.add("/c");
			expect(await (await cache.match("/c"))!.text()).toBe("app /c");
			expect(await cache.keys()).toHaveLength(3);
		} finally {
			Object.defineProperty(globalThis, "fetch", original);
		}
	});
});

describe("WebCacheStorage", () => {
	const make = () =>
		new module.WebCacheStorage((name) => new module.WebNativeCache(name));

	test("knows the caches of before the worker restarted", async () => {
		await (await fake.caches.open("old")).put("/a", new Response("old"));
		const caches = make();
		await caches.open("new");
		expect(await caches.keys()).toEqual(["old", "new"]);
		expect(await caches.has("old")).toBe(true);
		expect(await caches.has("other")).toBe(false);
		expect(await (await caches.match("/a"))!.text()).toBe("old");
		expect(await caches.match("/a", {cacheName: "new"})).toBeUndefined();
		expect(await caches.match("/a", {cacheName: "other"})).toBeUndefined();
		expect(await caches.delete("old")).toBe(true);
		expect(await caches.delete("old")).toBe(false);
		expect(fake.caches.stored.has("old")).toBe(false);
	});

	test("hides the caches that hold static assets", async () => {
		const name = `shovel-assets:${ORIGIN}/:abc`;
		await (await fake.caches.open(name)).put("/a", new Response("asset"));
		const caches = make();
		expect(await caches.keys()).toEqual([]);
		expect(await caches.has(name)).toBe(false);
		expect(await caches.match("/a")).toBeUndefined();
		expect(await caches.delete(name)).toBe(false);
		expect(fake.caches.stored.has(name)).toBe(true);
	});
});
