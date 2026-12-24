/**
 * End-to-end tests of an app built for the web platform, in real browsers.
 *
 * Run with `bun run test:e2e:web`. It needs Playwright's Chromium:
 * `bunx playwright install chromium`. They also pass in Playwright's WebKit on
 * macOS, with `E2E_BROWSERS=chromium,webkit`. That is not the default because
 * its Linux build, which CI would use, has not been tried, and neither has
 * Firefox.
 */
import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {
	test,
	expect,
	describe,
	beforeAll,
	afterAll,
	beforeEach,
} from "bun:test";
import {chromium, webkit} from "playwright";
import type {Browser, BrowserType, Page} from "playwright";
import type {DevServer} from "@b9g/platform/module";
import {buildForProduction} from "../../../../src/commands/build.js";
import {ServerBundler} from "../../../../src/utils/bundler.js";
// @ts-expect-error A JavaScript module without declarations
import {copyFixtureToTemp} from "../../../../test/utils.js";
import * as platformModule from "../../src/platform.js";

const browserTypes: Record<string, BrowserType> = {chromium, webkit};
const names = (import.meta.env.E2E_BROWSERS ?? "chromium")
	.split(",")
	.map((name) => name.trim())
	.filter((name) => name in browserTypes);

interface Fixture {
	src: string;
	dist: string;
	cleanup(): Promise<void>;
}

function build(fixture: Fixture): Promise<unknown> {
	return buildForProduction({
		entrypoint: join(fixture.src, "app.js"),
		outDir: fixture.dist,
		platform: "web",
	});
}

/** Change the fixture's version, which is in its bundle and on its page */
async function setVersion(fixture: Fixture, version: string): Promise<void> {
	await writeFile(
		join(fixture.src, "version.js"),
		`export const version = ${JSON.stringify(version)};\n`,
	);
}

/** Load a page until it has the text, whatever navigations happen meanwhile */
async function waitForText(page: Page, text: string): Promise<void> {
	await page.locator("body", {hasText: text}).waitFor({timeout: 15000});
}

function getJSON(page: Page, path: string): Promise<any> {
	return page.evaluate(async (path) => (await fetch(path)).json(), path);
}

for (const name of names) {
	describe(`a production build in ${name}`, () => {
		let fixture: Fixture;
		let server: ReturnType<typeof Bun.serve>;
		let browser: Browser;
		let page: Page;
		let origin: string;
		/** The host's page for the app's paths */
		let hostPage: string;
		/** Paths the network was asked for */
		let requests: string[] = [];
		/**
		 * The same without the page itself. WebKit sometimes requests that from
		 * the network as well, even though it shows the worker's response.
		 */
		const getSubresourceRequests = () =>
			requests.filter((path) => path !== "/");

		/** A static file host, as the README describes */
		async function serve(request: Request): Promise<Response> {
			const {pathname} = new URL(request.url);
			requests.push(pathname);
			const html = {"Content-Type": "text/html"};
			if (pathname === "/moved.html") {
				return Response.redirect(new URL("/target.html", request.url), 302);
			}
			if (pathname === "/target.html") {
				return new Response("<h1>target</h1>", {headers: html});
			}
			if (pathname === "/from-the-network.txt") {
				return new Response("network");
			}
			if (pathname === "/sw.js") {
				return new Response(
					await readFile(join(fixture.dist, "server", "worker.js")),
					{headers: {"Content-Type": "text/javascript"}},
				);
			}
			if (pathname.startsWith("/assets/")) {
				const file = Bun.file(join(fixture.dist, "public", pathname));
				return (await file.exists())
					? new Response(file)
					: new Response("Not Found", {status: 404});
			}
			return new Response(hostPage, {headers: html});
		}

		/** Register the worker and load the app's page */
		async function start(): Promise<void> {
			await page.goto(origin + "/");
			await waitForText(page, "host");
			await page.evaluate(async () => {
				const container = (navigator as any).serviceWorker;
				const claimed = new Promise((resolve) => {
					container.addEventListener("controllerchange", resolve);
				});
				await container.register("/sw.js");
				await claimed;
			});
			requests = [];
			await page.goto(origin + "/");
		}

		beforeAll(async () => {
			browser = await browserTypes[name].launch();
		});

		afterAll(async () => {
			await browser?.close();
		});

		beforeEach(async () => {
			await page?.context().close();
			await server?.stop(true);
			await fixture?.cleanup();
			hostPage = "<h1>host</h1>";
			fixture = await copyFixtureToTemp("web-app");
			await build(fixture);
			server = Bun.serve({port: 0, hostname: "127.0.0.1", fetch: serve});
			origin = `http://127.0.0.1:${server.port}`;
			page = await (await browser.newContext()).newPage();
			await start();
		});

		afterAll(async () => {
			await server?.stop(true);
			await fixture?.cleanup();
		});

		test("the worker serves the app's page and its asset", async () => {
			expect(await page.textContent("h1")).toBe("version one");
			// The stylesheet applies, though it was not requested again
			expect(
				await page.evaluate(
					() =>
						(globalThis as any).getComputedStyle(
							(globalThis as any).document.body,
						).color,
				),
			).toBe("rgb(1, 2, 3)");
			expect(getSubresourceRequests()).toEqual([]);
		});

		test("the page in the README starts the app on a first visit", async () => {
			const readme = await readFile(
				join(import.meta.dir, "..", "..", "README.md"),
				"utf8",
			);
			hostPage = readme.match(/```html\n([^]*?)```/)![1];
			const context = await browser.newContext();
			try {
				const visitor = await context.newPage();
				await visitor.goto(origin + "/");
				await waitForText(visitor, "version one");
			} finally {
				await context.close();
			}
		});

		test("the app works without the host", async () => {
			await server.stop(true);
			await page.reload();
			expect(await page.textContent("h1")).toBe("version one");
		});

		test("install and activate run once per build", async () => {
			const state = await getJSON(page, "/state");
			expect(state.events).toEqual(["install:1", "activate:1"]);
			// Shovel's own asset cache is not listed
			expect(state.caches).toEqual(["state"]);
			await page.reload();
			expect((await getJSON(page, "/state")).events).toEqual([
				"install:1",
				"activate:1",
			]);
		});

		// Only Chromium's debugging protocol can stop a worker
		test.skipIf(name !== "chromium")(
			"a worker the browser has restarted goes on as before",
			async () => {
				const session = await page.context().newCDPSession(page);
				await session.send("ServiceWorker.enable");
				await session.send("ServiceWorker.stopAllWorkers");

				const state = await getJSON(page, "/state");
				expect(state.events).toEqual(["install:1", "activate:1"]);
				expect(state.caches).toEqual(["state"]);
				await page.reload();
				expect(await page.textContent("h1")).toBe("version one");
			},
		);

		test("waitUntil() work goes on after the response", async () => {
			const results = await page.evaluate(async () => {
				const started = await (await fetch("/background")).text();
				const cache = await caches.open("state");
				const early = await cache.match("/background");
				for (let i = 0; i < 50; i++) {
					const response = await cache.match("/background");
					if (response) return [started, !!early, await response.text()];
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				return [started, !!early, "timed out"];
			});
			expect(results).toEqual(["started", false, "done"]);
		});

		test("concurrent requests do not share context", async () => {
			const results = await page.evaluate(() =>
				Promise.all(
					["a", "b"].map(async (id) => (await fetch(`/context/${id}`)).json()),
				),
			);
			// Each request sees the cookie it set, and not the other's
			expect(results).toEqual([
				{
					before: true,
					after: "InvalidStateError",
					cookies: ["a=value-of-a"],
				},
				{
					before: true,
					after: "InvalidStateError",
					cookies: ["b=value-of-b"],
				},
			]);
			// Once both have responded the browser has both cookies
			const cookies = await page.context().cookies();
			expect(cookies.map((c) => `${c.name}=${c.value}`).sort()).toEqual([
				"a=value-of-a",
				"b=value-of-b",
			]);
			// And a later request can read them
			const {cookies: later} = await getJSON(page, "/context/c");
			expect(later.sort()).toEqual([
				"a=value-of-a",
				"b=value-of-b",
				"c=value-of-c",
			]);
		});

		test("a route behind middleware can use the request's cookies", async () => {
			const cookie = await getJSON(page, "/cookies");
			expect(cookie).toMatchObject({name: "from", value: "router"});
			const [stored] = await page.context().cookies();
			expect(stored).toMatchObject({name: "from", value: "router"});
		});

		test("the app can fetch from itself", async () => {
			expect(await getJSON(page, "/self")).toEqual({version: "one"});
			expect(getSubresourceRequests()).toEqual([]);
		});

		test("a request the app leaves alone goes to the network", async () => {
			expect(
				await page.evaluate(async () =>
					(await fetch("/from-the-network.txt")).text(),
				),
			).toBe("network");
			expect(getSubresourceRequests()).toEqual(["/from-the-network.txt"]);
		});

		test("a request to another origin is not given to the app", async () => {
			const other = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () =>
					new Response("other", {
						headers: {"Access-Control-Allow-Origin": "*"},
					}),
			});
			try {
				const url = `http://127.0.0.1:${other.port}/state`;
				expect(
					await page.evaluate(async (url) => (await fetch(url)).text(), url),
				).toBe("other");
			} finally {
				await other.stop(true);
			}
		});

		test("a page can be a response that followed a redirect", async () => {
			const response = await page.goto(origin + "/proxied");
			expect(response!.status()).toBe(200);
			expect(await page.textContent("h1")).toBe("target");
			expect(page.url()).toBe(origin + "/proxied");
		});

		test("an error in the app is a 500 response without details", async () => {
			const response = await page.goto(origin + "/broken");
			expect(response!.status()).toBe(500);
			expect(await page.textContent("body")).toBe("Internal Server Error");
		});

		test("the app's message listener works", async () => {
			const reply = await page.evaluate(async () => {
				const container = (navigator as any).serviceWorker;
				const message = new Promise<any>((resolve) => {
					container.addEventListener("message", resolve);
				});
				container.startMessages();
				container.controller.postMessage("ping");
				return (await message).data;
			});
			expect(reply).toBe("one got ping");
		});

		test("a changed build takes over", async () => {
			const getAssetCaches = () =>
				page.evaluate(async () =>
					(await caches.keys()).filter((name) =>
						name.startsWith("shovel-assets:"),
					),
				);
			const [before] = await getAssetCaches();

			await setVersion(fixture, "two");
			await writeFile(
				join(fixture.src, "style.css"),
				"body { color: rgb(4, 5, 6); }",
			);
			await build(fixture);
			await page.evaluate(async () => {
				const container = (navigator as any).serviceWorker;
				const claimed = new Promise((resolve) => {
					container.addEventListener("controllerchange", resolve);
				});
				await (await container.getRegistration()).update();
				await claimed;
			});
			requests = [];
			await page.reload();

			expect(await page.textContent("h1")).toBe("version two");
			expect(
				await page.evaluate(
					() =>
						(globalThis as any).getComputedStyle(
							(globalThis as any).document.body,
						).color,
				),
			).toBe("rgb(4, 5, 6)");
			expect(getSubresourceRequests()).toEqual([]);
			// The old build's assets are gone
			const after = await getAssetCaches();
			expect(after).toHaveLength(1);
			expect(after[0]).not.toBe(before);
		});

		test("a build whose asset is missing does not take over", async () => {
			await setVersion(fixture, "two");
			await writeFile(join(fixture.src, "style.css"), "body { color: red; }");
			await build(fixture);
			const worker = join(fixture.dist, "server", "worker.js");
			const script = await readFile(worker, "utf8");
			await writeFile(worker, script.replaceAll("/style-", "/missing-"));

			const state = await page.evaluate(async () => {
				const registration = await (
					navigator as any
				).serviceWorker.getRegistration();
				await registration.update();
				const worker = registration.installing;
				return new Promise((resolve) => {
					const check = () => {
						if (worker.state !== "installing") resolve(worker.state);
					};
					worker.addEventListener("statechange", check);
					check();
				});
			});
			expect(state).toBe("redundant");
			await page.reload();
			expect(await page.textContent("h1")).toBe("version one");
		});
	});

	describe(`the dev server in ${name}`, () => {
		let fixture: Fixture;
		let server: DevServer;
		let browser: Browser;
		let page: Page;

		async function buildForDevelopment(): Promise<string> {
			const {outputs} = await new ServerBundler({
				entrypoint: join(fixture.src, "app.js"),
				outDir: fixture.dist,
				platformModule,
				platformESBuildConfig: platformModule.getESBuildConfig(),
				development: true,
			}).build();
			return outputs.worker!;
		}

		beforeAll(async () => {
			fixture = await copyFixtureToTemp("web-app");
			server = await platformModule.createDevServer({
				port: 0,
				host: "127.0.0.1",
				workerPath: await buildForDevelopment(),
			});
			browser = await browserTypes[name].launch();
			page = await (await browser.newContext()).newPage();
		});

		afterAll(async () => {
			await browser?.close();
			await server?.close();
			await fixture?.cleanup();
		});

		test("the first visit starts the worker and shows the app", async () => {
			await page.goto(server.url);
			await waitForText(page, "version one");
		});

		test("a rebuild reloads the page with the new build, every time", async () => {
			for (const version of ["two", "three"]) {
				await setVersion(fixture, version);
				await server.reload(await buildForDevelopment());
				await waitForText(page, `version ${version}`);
			}
		});

		test("a page the app does not handle says so", async () => {
			await page.goto(server.url + "/from-the-network.txt");
			await waitForText(
				page,
				"The app did not respond to /from-the-network.txt",
			);
		});
	});
}
