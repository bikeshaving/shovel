import {describe, expect, test} from "bun:test";

import {
	type ClientNavigation,
	type NavigateEventLike,
	type NavigationLike,
	Router,
} from "../src/index.js";
import {trailingSlash} from "../src/middleware.js";

const origin = "http://x.com";

function makeServer(): Router {
	const h = async (request: Request) =>
		new Response(`${request.method} ${new URL(request.url).pathname}`);
	const server = new Router();
	server.use(trailingSlash("strip"));
	server.redirect("/old/:id", "/posts/:id");
	server.redirect("/away", "https://other.example/");
	server.redirect("/a", "/b");
	server.redirect("/b", "/a");
	server.route("/", {name: "home"}).get(h);
	server
		.route("/posts/:id", {name: "post"})
		.get(h)
		.post(async (request, {params}) => {
			const title = (await request.formData()).get("title");
			return Response.redirect(
				`${origin}/posts/${params.id}?saved=${title}`,
				303,
			);
		});
	server.route("/docs/").get(h);
	// Redirects only the server knows about
	server
		.route("/gate", {name: "gate"})
		.get(async () => Response.redirect(origin + "/posts/1", 302));
	server
		.route("/exit", {name: "exit"})
		.get(async () => Response.redirect(origin + "/secret", 302));
	server
		.route("/broken", {name: "broken"})
		.get(async () => new Response("broken", {status: 500}));
	server.route("/secret", {serialize: false}).get(h);
	return server;
}

/** What fetch does with a server: follow its redirects, and say so */
function fetchFrom(
	server: Router,
	requests: string[] = [],
): (request: Request) => Promise<Response> {
	return async (request: Request): Promise<Response> => {
		let response = await server.handle(request);
		let url = request.url;
		requests.push(`${request.method} ${url.slice(origin.length)}`);
		let redirected = false;
		while (response.status >= 300 && response.status < 400) {
			url = new URL(response.headers.get("Location")!, url).href;
			redirected = true;
			requests.push(`GET ${url.slice(origin.length)}`);
			response = await server.handle(new Request(url));
		}
		Object.defineProperty(response, "url", {value: url});
		Object.defineProperty(response, "redirected", {value: redirected});
		return response;
	};
}

function path(href: string): string {
	return href.startsWith(origin + "/") ? href.slice(origin.length) : href;
}

/**
 * A stand-in for window.navigation. It logs what the listener did with each
 * navigation and when each URL committed, feeds navigate() and reload()
 * back in as new navigations, and aborts a navigation when another starts.
 */
class FakeNavigation implements NavigationLike {
	listeners: Set<(event: NavigateEventLike) => void>;
	log: string[];
	pending: Array<Promise<void>>;

	/** The committed URL */
	current: string;
	ongoing: AbortController | null;

	constructor() {
		this.listeners = new Set();
		this.log = [];
		this.pending = [];
		this.current = origin + "/";
		this.ongoing = null;
	}

	addEventListener(
		_type: "navigate",
		listener: (e: NavigateEventLike) => void,
	): void {
		this.listeners.add(listener);
	}

	removeEventListener(
		_type: "navigate",
		listener: (e: NavigateEventLike) => void,
	): void {
		this.listeners.delete(listener);
	}

	navigate(
		url: string,
		options: {history?: string; info?: unknown} = {},
	): void {
		this.dispatch(url, {
			navigationType: options.history === "replace" ? "replace" : "push",
			info: options.info,
		});
	}

	reload(): void {
		this.dispatch(this.current, {navigationType: "reload"});
	}

	dispatch(
		url: string,
		init: Partial<Pick<
			NavigateEventLike,
			"canIntercept" |
				"cancelable" |
				"hashChange" |
				"downloadRequest" |
				"formData" |
				"navigationType" |
				"info"
		>> = {},
	): void {
		let href = new URL(url, origin).href;
		const controller = new AbortController();
		if (init.downloadRequest == null) {
			this.ongoing?.abort();
			this.ongoing = controller;
		}
		let outcome = "browser";
		let handlers: Parameters<NavigateEventLike["intercept"]>[0];
		const event: NavigateEventLike = {
			canIntercept: new URL(href).origin === origin,
			cancelable: true,
			hashChange: false,
			downloadRequest: null,
			formData: null,
			navigationType: "push",
			...init,
			destination: {url: href},
			signal: controller.signal,
			preventDefault: () => {
				outcome = "cancelled";
			},
			intercept: (options) => {
				outcome = options?.precommitHandler ? "held" : "intercepted";
				handlers = options;
			},
		};
		// Reserve this navigation's place before any navigation it starts
		const index = this.log.push("") - 1;
		for (const listener of this.listeners) listener(event);
		this.log[index] = `${event.navigationType} ${path(href)} ${outcome}`;
		if (outcome === "held") {
			this.pending.push(
				(async () => {
					await handlers!.precommitHandler!({
						redirect: (to) => {
							href = to;
						},
					});
					if (controller.signal.aborted) {
						this.log.push(`dropped ${path(href)}`);
						return;
					}
					this.current = href;
					this.log.push(`commit ${path(href)}`);
					await handlers!.handler?.();
				})(),
			);
		} else if (outcome === "intercepted") {
			this.current = href;
			const {handler} = handlers ?? {};
			const done = handler?.();
			if (done) this.pending.push(done);
		}
	}

	/** Wait for every navigation, and any it started, to finish */
	async settle(): Promise<void> {
		for (let i = 0; i < 5; i++) {
			await new Promise((resolve) => setTimeout(resolve, 1));
			await Promise.allSettled(this.pending);
		}
	}
}

/**
 * router.connect(), with the two things a test has to stand in for: whether
 * the browser has precommit handlers, which connect() reads off the global,
 * and the server, which a last middleware answers for in place of fetch.
 */
function listen(
	router: Router,
	render: (
		response: Response,
		navigation: ClientNavigation,
	) => void | Promise<void>,
	options: {
		navigation: NavigationLike;
		precommit: boolean;
		fetch: (request: Request) => Response | Promise<Response>;
	},
): () => void {
	const global = globalThis as {NavigationPrecommitController?: unknown};
	if (options.precommit) {
		global.NavigationPrecommitController = class {};
	} else {
		delete global.NavigationPrecommitController;
	}
	router.use(options.fetch);
	return router.connect(options.navigation, render);
}

function setup(
	precommit: boolean,
	server = makeServer(),
): {
	navigation: FakeNavigation;
	requests: string[];
	client: Router;
	stop: () => void;
} {
	const navigation = new FakeNavigation();
	const requests: string[] = [];
	const client = Router.fromJSON(JSON.stringify(server));
	const stop = listen(
		client,
		async (response, nav) => {
			navigation.log.push(
				`render ${path(nav.url.href)} ${nav.route.name} ${response.status} ${await response.text()}`,
			);
		},
		{navigation, precommit, fetch: fetchFrom(server, requests)},
	);
	return {navigation, requests, client, stop};
}

describe("router.resolve()", () => {
	test("agrees with handle() on a router from fromJSON()", async () => {
		const client = Router.fromJSON(JSON.stringify(makeServer()));
		const paths = [
			"/",
			"/posts/1",
			"/posts/1/",
			"/old/7",
			"/old/7?x=1",
			"/docs",
			"/docs/",
			"/missing",
			"/missing/",
			"/away",
			"/a",
			"/b",
			"/secret",
		];
		for (const path of paths) {
			for (const method of ["GET", "POST"]) {
				const response = await client.handle(
					new Request(origin + path, {method}),
				);
				const expected = response.status === 301
					? response.headers.get("Location")
					: null;
				const {redirect} = client.resolve(origin + path, method) ?? {};
				expect([path, method, redirect?.location ?? null]).toEqual([
					path,
					method,
					expected,
				]);
			}
		}
	});

	test("reports the matching route, its params and its name", () => {
		const client = Router.fromJSON(JSON.stringify(makeServer()));
		expect(client.resolve(origin + "/posts/42")).toEqual({
			route: {
				params: {id: "42"},
				methods: ["GET", "POST"],
				name: "post",
				pattern: "/posts/:id",
			},
		});
		expect(client.resolve(origin + "/posts/42", "DELETE")).toBe(null);
		expect(client.resolve(origin + "/missing")).toBe(null);
		// Left out of the serialized router, so the server must answer
		expect(client.resolve(origin + "/secret")).toBe(null);
	});

	test("a redirect comes before a route, a fallback redirect after", () => {
		const router = new Router();
		router.route("/x").get(async () => new Response("x"));
		router.redirect("/x", "/y");
		router.route("/kept").get(async () => new Response("kept"));
		router.redirect("/kept", "/gone", {fallback: true});
		expect(router.resolve(origin + "/x")).toEqual({
			redirect: {location: origin + "/y", status: 301},
		});
		const {route} = router.resolve(origin + "/kept") ?? {};
		expect(route?.pattern).toBe("/kept");
	});
});

describe("router.connect()", () => {
	test("with a precommit handler, the URL commits once the response is in", async () => {
		const {navigation, requests} = setup(true);
		navigation.dispatch("/posts/42?draft=1");
		await navigation.settle();

		expect(navigation.log).toEqual([
			"push /posts/42?draft=1 held",
			"commit /posts/42?draft=1",
			"render /posts/42?draft=1 post 200 GET /posts/42",
		]);
		expect(requests).toEqual(["GET /posts/42?draft=1"]);
	});

	test("without one, the URL commits first", async () => {
		const {navigation, requests} = setup(false);
		navigation.dispatch("/posts/42?draft=1");
		expect(navigation.current).toBe(origin + "/posts/42?draft=1");
		await navigation.settle();

		expect(navigation.log).toEqual([
			"push /posts/42?draft=1 intercepted",
			"render /posts/42?draft=1 post 200 GET /posts/42",
		]);
		expect(requests).toEqual(["GET /posts/42?draft=1"]);
	});

	for (const precommit of [true, false]) {
		const mode = precommit ? "precommit" : "no precommit";
		const first = precommit ? "held" : "intercepted";

		describe(mode, () => {
			test("leaves what the router has no answer for to the browser", async () => {
				const {navigation, requests} = setup(precommit);
				navigation.dispatch("/missing");
				navigation.dispatch("/secret");
				navigation.dispatch("https://other.example/posts/1");
				navigation.dispatch("/posts/1", {hashChange: true});
				navigation.dispatch("/posts/1", {downloadRequest: "post.html"});
				navigation.dispatch("/posts/1", {navigationType: "reload"});
				navigation.dispatch("/old/1", {navigationType: "reload"});
				await navigation.settle();

				expect(navigation.log).toEqual([
					"push /missing browser",
					"push /secret browser",
					"push https://other.example/posts/1 browser",
					"push /posts/1 browser",
					"push /posts/1 browser",
					"reload /posts/1 browser",
					"reload /old/1 browser",
				]);
				expect(requests).toEqual([]);
			});

			test("applies the router's redirects without a request", async () => {
				const {navigation, requests} = setup(precommit);
				navigation.dispatch("/old/7?x=1");
				await navigation.settle();
				navigation.dispatch("/posts/8/");
				await navigation.settle();

				expect(
					navigation.log.filter((line) => !line.startsWith("commit")),
				).toEqual(
					[
						"push /old/7?x=1 cancelled",
						`push /posts/7?x=1 ${first}`,
						"render /posts/7?x=1 post 200 GET /posts/7",
						"push /posts/8/ cancelled",
						`push /posts/8 ${first}`,
						"render /posts/8 post 200 GET /posts/8",
					],
				);
				expect(requests).toEqual(["GET /posts/7?x=1", "GET /posts/8"]);
			});

			test("a redirect to another origin goes to the browser", async () => {
				const {navigation} = setup(precommit);
				navigation.dispatch("/away");
				await navigation.settle();
				expect(navigation.log).toEqual([
					"push /away cancelled",
					"push https://other.example/ browser",
				]);
			});

			test("redirects that loop are left to the browser", async () => {
				const {navigation, requests} = setup(precommit);
				navigation.dispatch("/a");
				await navigation.settle();
				expect(navigation.log).toEqual(["push /a browser"]);
				expect(requests).toEqual([]);
			});

			test("a redirect the server sends is shown at its target, with one request for it", async () => {
				const {navigation, requests} = setup(precommit);
				navigation.dispatch("/gate");
				await navigation.settle();

				expect(navigation.log).toEqual(
					precommit
						? [
							"push /gate held",
							"commit /posts/1",
							"render /posts/1 post 200 GET /posts/1",
						]
						: [
							"push /gate intercepted",
							"replace /posts/1 intercepted",
							"render /posts/1 post 200 GET /posts/1",
						],
				);
				expect(requests).toEqual(["GET /gate", "GET /posts/1"]);
				expect(navigation.current).toBe(origin + "/posts/1");
			});

			test("the request behind a redirected response is not aborted", async () => {
				// Its body is still to be read when the response is rendered
				const server = makeServer();
				const navigation = new FakeNavigation();
				const aborted: boolean[] = [];
				listen(
					Router.fromJSON(JSON.stringify(server)),
					(_response, nav) => {
						aborted.push(nav.request.signal.aborted);
					},
					{navigation, precommit, fetch: fetchFrom(server)},
				);
				navigation.dispatch("/gate");
				await navigation.settle();
				expect(aborted).toEqual([false]);
			});

			test("a form POST is sent with its data, and its redirect followed", async () => {
				const {navigation, requests} = setup(precommit);
				const formData = new FormData();
				formData.set("title", "hello");
				navigation.dispatch("/posts/5", {formData});
				await navigation.settle();

				expect(navigation.log.at(-1)).toBe(
					"render /posts/5?saved=hello post 200 GET /posts/5",
				);
				expect(requests).toEqual(["POST /posts/5", "GET /posts/5?saved=hello"]);
				expect(navigation.current).toBe(origin + "/posts/5?saved=hello");
				// "/" has a route, but not for POST
				navigation.dispatch("/", {formData});
				expect(navigation.log.at(-1)).toBe("push / browser");
			});

			test("a server redirect to a page the router does not know is loaded by the browser", async () => {
				const {navigation} = setup(precommit);
				navigation.dispatch("/exit");
				await navigation.settle();

				expect(navigation.log).toContain(
					precommit ? "push /secret browser" : "replace /secret browser",
				);
				expect(navigation.log.some((line) => line.startsWith("render"))).toBe(
					false,
				);
			});

			test("an error response is rendered, and load() gives up on it", async () => {
				const server = makeServer();
				const navigation = new FakeNavigation();
				listen(
					Router.fromJSON(JSON.stringify(server)),
					(response, nav) => {
						navigation.log.push(`render ${response.status}`);
						if (!response.ok) nav.load();
					},
					{navigation, precommit, fetch: fetchFrom(server)},
				);
				navigation.dispatch("/broken");
				await navigation.settle();

				expect(navigation.log.slice(-2)).toEqual([
					"render 500",
					"reload /broken browser",
				]);
			});

			test("a request that fails is rendered as an error response", async () => {
				const navigation = new FakeNavigation();
				listen(
					Router.fromJSON(JSON.stringify(makeServer())),
					(response) => {
						navigation.log.push(`render ${response.status}`);
					},
					{
						navigation,
						precommit,
						fetch: async () => {
							throw new TypeError("Failed to fetch");
						},
					},
				);
				navigation.dispatch("/posts/1");
				await navigation.settle();
				expect(navigation.log.at(-1)).toBe("render 500");
			});

			test("the router's middleware runs around the request", async () => {
				const server = makeServer();
				const client = Router.fromJSON(JSON.stringify(server));
				const seen: string[] = [];
				client.use(async function *(request: Request) {
					request.headers.set("X-Client", "1");
					const response: Response = yield request;
					seen.push(`${request.method} ${response.status}`);
					return response;
				});
				client.use((request: Request) =>
					new URL(request.url).pathname === "/posts/9"
						? Response.redirect(origin + "/posts/1", 302)
						: null,
				);
				const navigation = new FakeNavigation();
				const headers: Array<string | null> = [];
				listen(
					client,
					(response, nav) => {
						navigation.log.push(`render ${path(nav.url.href)}`);
					},
					{
						navigation,
						precommit,
						fetch: (request) => {
							headers.push(request.headers.get("X-Client"));
							return server.handle(request);
						},
					},
				);
				navigation.dispatch("/posts/2");
				await navigation.settle();
				// Middleware answers with a redirect: no request for /posts/9
				navigation.dispatch("/posts/9");
				await navigation.settle();

				expect(headers).toEqual(["1", "1"]);
				expect(seen).toEqual(["GET 200", "GET 302", "GET 200"]);
				expect(
					navigation.log.filter((line) => line.startsWith("render")),
				).toEqual(
					["render /posts/2", "render /posts/1"],
				);
				expect(navigation.current).toBe(origin + "/posts/1");
			});

			test("a navigation superseded before its response is in is not rendered", async () => {
				const {navigation} = setup(precommit);
				navigation.dispatch("/posts/1");
				navigation.dispatch("/posts/2");
				await navigation.settle();

				expect(
					navigation.log.filter((line) => line.startsWith("render")),
				).toEqual(
					["render /posts/2 post 200 GET /posts/2"],
				);
				expect(navigation.current).toBe(origin + "/posts/2");
			});

			test("a replace stays a replace", async () => {
				const {navigation} = setup(precommit);
				navigation.dispatch("/old/1", {navigationType: "replace"});
				navigation.dispatch("/gate", {navigationType: "replace"});
				await navigation.settle();
				expect(
					navigation.log.filter((line) => line.startsWith("push")),
				).toEqual([]);
				expect(navigation.current).toBe(origin + "/posts/1");
			});

			test("back and forward change the URL first, and a redirect replaces the entry", async () => {
				const {navigation, requests} = setup(precommit);
				navigation.dispatch("/posts/3", {navigationType: "traverse"});
				expect(navigation.current).toBe(origin + "/posts/3");
				await navigation.settle();
				navigation.dispatch("/gate", {
					navigationType: "traverse",
					cancelable: false,
				});
				await navigation.settle();
				navigation.dispatch("/old/2", {
					navigationType: "traverse",
					cancelable: false,
				});
				await navigation.settle();

				expect(
					navigation.log.filter((line) => !line.startsWith("commit")),
				).toEqual(
					[
						"traverse /posts/3 intercepted",
						"render /posts/3 post 200 GET /posts/3",
						"traverse /gate intercepted",
						"replace /posts/1 intercepted",
						"render /posts/1 post 200 GET /posts/1",
						"traverse /old/2 browser",
						`replace /posts/2 ${first}`,
						"render /posts/2 post 200 GET /posts/2",
					],
				);
				expect(requests).toEqual([
					"GET /posts/3",
					"GET /gate",
					"GET /posts/1",
					"GET /posts/2",
				]);
			});
		});
	}

	test("stops listening, and does nothing without a Navigation API", async () => {
		const {navigation, stop} = setup(false);
		navigation.dispatch("/posts/1");
		stop();
		navigation.dispatch("/posts/2");
		await navigation.settle();
		expect(navigation.log).toEqual([
			"push /posts/1 intercepted",
			"push /posts/2 browser",
		]);

		const noop = new Router().connect(undefined, () => {});
		expect(() => noop()).not.toThrow();
	});
});
