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

let runtime: typeof import("../src/runtime.js");
let caches: typeof import("../src/caches.js");

const scope = globalThis as any;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
	install();
	runtime = await import("../src/runtime.js");
	caches = await import("../src/caches.js");
});
beforeEach(reset);
afterAll(() => {
	setAssetsManifest(null);
	restore();
});

function start(
	loadApp: () => void,
	{development = false, files = {} as Record<string, string>} = {},
): void {
	runtime.startServiceWorker({
		config: {
			caches: {"*": {impl: caches.WebNativeCache}},
			// Quiet: some of these tests fail requests on purpose
			logging: {loggers: [{category: "shovel", sinks: []}]},
		},
		assets: makeManifest(files),
		loadApp,
		development,
	});
}

/** Send the worker an install or activate event */
async function lifecycle(type: "install" | "activate"): Promise<void> {
	const promises: Promise<unknown>[] = [];
	fake.listeners.get(type)!({
		waitUntil: (promise: Promise<unknown>) => promises.push(promise),
	});
	await Promise.all(promises);
}

/** Send the worker a fetch event, as the browser would */
function request(path: string, init: Record<string, unknown> = {}) {
	const request = new Request(new URL(path, ORIGIN));
	// Properties that only a browser can set
	for (const [key, value] of Object.entries(init)) {
		Object.defineProperty(request, key, {value});
	}
	const waited: Promise<unknown>[] = [];
	const result: {response: Promise<Response> | null} = {response: null};
	fake.listeners.get("fetch")!({
		request,
		clientId: "client",
		resultingClientId: "",
		handled: Promise.resolve(undefined),
		preloadResponse: Promise.resolve(undefined),
		waitUntil: (promise: Promise<unknown>) => {
			waited.push(promise);
			promise.catch(() => {});
		},
		respondWith: (response: Promise<Response>) => {
			result.response = response;
		},
	});
	return {...result, waited};
}

const onFetch = (listener: (event: any) => void) => () =>
	scope.addEventListener("fetch", listener);

describe("startup", () => {
	test("the browser's listeners are added before the app loads", () => {
		let types: string[] = [];
		start(() => {
			types = [...fake.listeners.keys()].sort();
		});
		expect(types).toEqual(["activate", "fetch", "install"]);
	});

	test("the app sees the browser's own globals where they are better", () => {
		start(() => {
			expect(scope.registration).toBe(fake.registration);
			expect(scope.clients).toBe(fake.clients);
			expect(scope.indexedDB).toBe(fake.indexedDB);
			expect(scope.caches).toBeInstanceOf(caches.WebCacheStorage);
			expect(scope.directories).toBeDefined();
			expect(scope.cookieStore).toBeUndefined();
		});
		expect.assertions(6);
	});

	test("other events go to the browser", () => {
		const listener = () => {};
		start(() => scope.addEventListener("push", listener));
		expect(fake.listeners.get("push")).toBe(listener);
	});
});

describe("lifecycle", () => {
	test("install and activate use the native functions", async () => {
		const events: string[] = [];
		fake.network.set(`${ORIGIN}/a.css`, () => new Response("a"));
		await fake.caches.open(`shovel-assets:${ORIGIN}/:old`);
		start(
			() => {
				scope.addEventListener("install", (event: any) => {
					event.waitUntil(sleep(5).then(() => events.push("install")));
				});
				scope.addEventListener("activate", (event: any) => {
					event.waitUntil(sleep(5).then(() => events.push("activate")));
				});
			},
			{files: {"/a.css": "1"}},
		);
		await lifecycle("install");
		expect(events).toEqual(["install"]);
		expect(fake.skipped).toBe(1);
		expect(fake.requests).toEqual([`${ORIGIN}/a.css`]);
		expect(fake.caches.stored.size).toBe(2);

		await lifecycle("activate");
		expect(events).toEqual(["install", "activate"]);
		expect(fake.clients.claimed).toBe(1);
		expect(fake.caches.stored.size).toBe(1);
	});

	test("a restarted worker does not install again", async () => {
		const events: string[] = [];
		start(() => {
			for (const type of ["install", "activate"]) {
				scope.addEventListener(type, () => events.push(type));
			}
			scope.addEventListener("fetch", (event: any) => {
				event.respondWith(new Response("ok"));
			});
		});
		expect(await (await request("/").response!).text()).toBe("ok");
		expect(events).toEqual([]);
	});

	test("a worker restarted before activation only activates", async () => {
		const events: string[] = [];
		start(() => {
			for (const type of ["install", "activate"]) {
				scope.addEventListener(type, () => events.push(type));
			}
		});
		await lifecycle("activate");
		expect(events).toEqual(["activate"]);
	});

	test("install fails if the app's handler or an asset does", async () => {
		start(() =>
			scope.addEventListener("install", (event: any) =>
				event.waitUntil(Promise.reject(new Error("no"))),
			),
		);
		await expect(lifecycle("install")).rejects.toThrow("no");
		start(() => {}, {files: {"/missing.css": "1"}});
		await expect(lifecycle("install")).rejects.toThrow("/missing.css: 404");
		expect(fake.skipped).toBe(0);
	});
});

describe("fetch events", () => {
	test("without respondWith() the browser handles the request", () => {
		start(onFetch(() => {}));
		expect(request("/").response).toBeNull();
	});

	test("other origins, and the dev server's own paths, skip the app", () => {
		const urls: string[] = [];
		start(
			onFetch((event) => {
				urls.push(event.request.url);
			}),
			{development: true},
		);
		request("https://other.example/");
		request("/__shovel/events");
		request("/a");
		expect(urls).toEqual([`${ORIGIN}/a`]);
	});

	test("waitUntil() reaches the browser, also after an await", async () => {
		const done: string[] = [];
		start(
			onFetch((event) => {
				event.waitUntil(sleep(5).then(() => done.push("early")));
				event.respondWith(
					(async () => {
						await sleep(1);
						event.waitUntil(sleep(10).then(() => done.push("late")));
						return new Response(event.clientId);
					})(),
				);
			}),
		);
		const {response, waited} = request("/");
		expect(await (await response!).text()).toBe("client");
		expect(waited).toHaveLength(3);
		await Promise.all(waited);
		expect(done).toEqual(["early", "late"]);
	});

	test("an error becomes a 500 response", async () => {
		start(
			onFetch((event) =>
				event.respondWith(Promise.reject(new Error("secret"))),
			),
		);
		const response = await request("/").response!;
		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain("secret");
	});

	test("a redirected response is replaced only for a navigation", async () => {
		const redirected = new Response("moved");
		Object.defineProperty(redirected, "redirected", {value: true});
		start(onFetch((event) => event.respondWith(redirected)));
		expect(await request("/", {redirect: "follow"}).response).toBe(redirected);
		const response = await request("/", {redirect: "manual"}).response!;
		expect(response).not.toBe(redirected);
		expect(response.redirected).toBe(false);
		expect(await response.text()).toBe("moved");
	});

	test("the live reload script is added to pages in development only", async () => {
		const loadApp = onFetch((event) =>
			event.respondWith(
				new Response("<h1>hi</h1>", {
					headers: {"Content-Type": "text/html", "Content-Length": "11"},
				}),
			),
		);
		const page = {destination: "document"};
		start(loadApp);
		expect(await (await request("/", page).response!).text()).toBe(
			"<h1>hi</h1>",
		);
		start(loadApp, {development: true});
		const response = await request("/", page).response!;
		expect(response.headers.has("content-length")).toBe(false);
		expect(await response.text()).toBe(
			'<h1>hi</h1><script type="module" src="/__shovel/client.js"></script>',
		);
		expect(await (await request("/", {destination: ""}).response!).text()).toBe(
			"<h1>hi</h1>",
		);
	});
});

describe("fetch() in the app", () => {
	test("a relative URL is answered by the app, or by the network", async () => {
		const urls: string[] = [];
		fake.network.set(`${ORIGIN}/file`, () => new Response("network"));
		start(
			onFetch((event) => {
				urls.push(event.request.url);
				if (event.request.url.endsWith("/file")) return;
				event.respondWith(new Response("app"));
			}),
		);
		request("/");
		expect(await (await scope.fetch("/a")).text()).toBe("app");
		expect(await (await scope.fetch("/file")).text()).toBe("network");
		expect(urls).toEqual([`${ORIGIN}/`, `${ORIGIN}/a`, `${ORIGIN}/file`]);
		// Protocol-relative: another host
		await scope.fetch("//other.example/x");
		expect(fake.requests.at(-1)).toBe("http://other.example/x");
	});

	test("a request that fetches itself is stopped", async () => {
		start(onFetch((event) => event.respondWith(scope.fetch("/loop"))));
		expect((await request("/loop").response!).status).toBe(500);
	});

	test("its waitUntil() extends the original request", async () => {
		start(
			onFetch((event) => {
				if (event.request.url.endsWith("/inner")) {
					event.waitUntil(sleep(1).then(() => "inner work"));
					event.respondWith(new Response("inner"));
				} else {
					event.respondWith(scope.fetch("/inner"));
				}
			}),
		);
		const {response, waited} = request("/");
		await response;
		expect(await Promise.all(waited)).toContain("inner work");
	});
});

describe("cookies", () => {
	const respond = (handler: (event: any) => Promise<unknown>) =>
		onFetch((event) =>
			event.respondWith(
				(async () => Response.json((await handler(event)) ?? null))(),
			),
		);
	const json = async (path: string) => (await request(path).response!).json();

	test("are read from the browser and written when the response is ready", async () => {
		fake.cookieStore.jar.set("old", {name: "old", value: "a%20b"});
		let during: string[] = [];
		start(
			respond(async ({cookieStore}) => {
				await cookieStore.set("new", "c d");
				await cookieStore.delete("old");
				during = [...fake.cookieStore.jar.keys()];
				return cookieStore.getAll();
			}),
		);
		const cookies = await json("/");
		expect(cookies.map((c: any) => [c.name, c.value])).toEqual([
			["new", "c d"],
		]);
		expect(during).toEqual(["old"]);
		const stored = [...fake.cookieStore.jar.values()];
		expect(stored).toMatchObject([
			{name: "new", value: "c%20d", path: "/", sameSite: "strict"},
		]);
	});

	test("are decoded as on a server", async () => {
		fake.cookieStore.jar.set("a", {name: "a", value: "x%20y"});
		fake.cookieStore.jar.set("b", {name: "b", value: "100%"});
		start(
			respond(async ({cookieStore}) => [
				(await cookieStore.get("a")).value,
				(await cookieStore.get("b")).value,
				await cookieStore.get("c"),
			]),
		);
		expect(await json("/")).toEqual(["x y", "100%", null]);
	});

	test("are not written if the request fails", async () => {
		start(
			respond(async ({cookieStore}) => {
				await cookieStore.set("a", "1");
				throw new Error("no");
			}),
		);
		expect((await request("/").response!).status).toBe(500);
		expect(fake.cookieStore.jar.size).toBe(0);
	});

	test("an HttpOnly cookie is refused, not made readable", async () => {
		start(
			respond(({cookieStore}) =>
				cookieStore
					.set({name: "session", value: "1", httpOnly: true})
					.catch((error: Error) => error.name),
			),
		);
		expect(await json("/")).toBe("NotSupportedError");
		expect(fake.cookieStore.jar.size).toBe(0);
	});

	test("one request never sees another's, by event or by global", async () => {
		start(
			respond(async (event) => {
				const id = new URL(event.request.url).pathname.slice(1);
				const before = scope.cookieStore === event.cookieStore;
				await event.cookieStore.set("id", id);
				await sleep(Number(id));
				// Bun has AsyncLocalStorage, so here the global still works. The
				// browser tests check that it throws without one.
				const after = scope.cookieStore === event.cookieStore;
				return [before, after, (await event.cookieStore.get("id")).value];
			}),
		);
		const results = await Promise.all(["/5", "/1", "/3"].map(json));
		expect(results).toEqual([
			[true, true, "5"],
			[true, true, "1"],
			[true, true, "3"],
		]);
		expect(scope.cookieStore).toBeUndefined();
	});
});
