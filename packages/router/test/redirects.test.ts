import {NotFound} from "@b9g/http-errors";
import {describe, expect, test} from "bun:test";

import {redirect, Router} from "../src/index.js";
import {trailingSlash} from "../src/middleware.js";

const req = (url: string) => new Request(url);

async function redirectOf(
	router: Router,
	url: string,
): Promise<{location: string | null; status: number} | null> {
	const res = await router.handle(req(url));
	if (res.status < 300 || res.status > 399) return null;
	return {location: res.headers.get("Location"), status: res.status};
}

describe("Redirects as data", () => {
	test("a redirect declared BEFORE a route shadows it (:param substitution)", async () => {
		const router = new Router();
		router.redirect("/old/:id", "/new/:id");
		router.route("/old/:id").get(async () => new Response("should not run"));

		const res = await router.handle(req("http://x.com/old/42"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/new/42");
	});

	test("a redirect declared AFTER a route shadows it too", async () => {
		const router = new Router();
		router.route("/legacy").get(async () => new Response("live"));
		router.redirect("/legacy", "/current");

		const res = await router.handle(req("http://x.com/legacy"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/current");
	});

	test("a redirect fires when no route matches", async () => {
		const gone = new Router();
		gone.redirect("/gone", "/home");
		const res = await gone.handle(req("http://x.com/gone"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/home");
	});

	test("regexp flavor rewrites with $1", async () => {
		const router = new Router();
		router.redirect(/^\/blog\/(\d+)\/(.+)$/, "/posts/$2", {status: 302});
		const res = await router.handle(req("http://x.com/blog/2024/hello"));
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toBe("http://x.com/posts/hello");
	});

	test("limiting a redirect to a prefix is done in the matcher", async () => {
		const router = new Router();
		router.redirect("/admin/:rest*", "/blocked");
		expect(await redirectOf(router, "http://x.com/admin/x")).not.toBeNull();
		expect(await redirectOf(router, "http://x.com/public/x")).toBeNull();
	});

	test("first matching redirect wins (declaration order)", async () => {
		const router = new Router();
		router.redirect("/a", "/first");
		router.redirect("/a", "/second");
		expect((await redirectOf(router, "http://x.com/a"))?.location).toBe(
			"http://x.com/first",
		);
	});

	test("PARITY: fromJSON reapplies redirects identically", async () => {
		const server = new Router();
		server.redirect("/old/:id", "/new/:id");
		server.redirect(/^\/x\/(.+)$/, "/y/$1", {status: 302});
		server.redirect("/tmp", "/home");

		const client = Router.fromJSON(JSON.stringify(server));
		for (const url of [
			"http://x.com/old/7",
			"http://x.com/x/deep/path",
			"http://x.com/tmp",
			"http://x.com/none",
		]) {
			expect(await redirectOf(client, url)).toEqual(
				await redirectOf(server, url),
			);
		}
	});

	test("the request query carries over unless the target sets its own", async () => {
		const router = new Router();
		router.redirect("/a", "/b");
		router.redirect("/c", "/d?fixed=1");
		expect((await redirectOf(router, "http://x.com/a?q=1"))?.location).toBe(
			"http://x.com/b?q=1",
		);
		expect((await redirectOf(router, "http://x.com/c?q=1"))?.location).toBe(
			"http://x.com/d?fixed=1",
		);
	});

	test("redirects serialize as plain data", () => {
		const router = new Router();
		router.redirect("/a", "/b");
		expect(router.toJSON().entries).toEqual([
			{redirect: {match: {pattern: "/a"}, target: "/b", status: 301}},
		]);
	});
});

describe("Redirects in mounted subrouters", () => {
	test("a pattern redirect moves under the mount path", async () => {
		const sub = new Router();
		sub.redirect("/old/:id", "/new/:id");
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api/old/42")).toEqual({
			location: "http://x.com/api/new/42",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/old/42")).toBe(null);
	});

	test("a regex redirect keeps its capture groups under the mount path", async () => {
		const sub = new Router();
		sub.redirect(/^\/docs\/(.+)$/, "/guides/$1", {status: 308});
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api/docs/a/b")).toEqual({
			location: "http://x.com/api/guides/a/b",
			status: 308,
		});
		expect(await redirectOf(router, "http://x.com/apidocs/a")).toBe(null);
		expect(await redirectOf(router, "http://x.com/docs/a")).toBe(null);
	});

	test("a target made only of a capture stays under the mount path", async () => {
		const sub = new Router();
		sub.redirect(/^(.+)\/$/, "$1");
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api/users/")).toEqual({
			location: "http://x.com/api/users",
			status: 301,
		});
	});

	test("an absolute URL target is left alone", async () => {
		const sub = new Router();
		sub.redirect("/away", "https://example.com/elsewhere");
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api/away")).toEqual({
			location: "https://example.com/elsewhere",
			status: 301,
		});
	});

	test("redirects keep their precedence over the subrouter's routes", async () => {
		const sub = new Router();
		sub.route("/a").get(async () => new Response("a"));
		sub.redirect("/a", "/b", {fallback: true});
		sub.route("/c").get(async () => new Response("c"));
		sub.redirect("/c", "/d");
		const router = new Router();
		router.mount("/api", sub);

		const a = await router.handle(req("http://x.com/api/a"));
		expect(a.status).toBe(200);
		expect(await redirectOf(router, "http://x.com/api/c")).toEqual({
			location: "http://x.com/api/d",
			status: 301,
		});
	});

	test("mounted redirects serialize and replay on the client", async () => {
		const sub = new Router();
		sub.redirect("/old/:id", "/new/:id");
		sub.route("/new/:id").get(async () => new Response("new"));
		const router = new Router();
		router.mount("/api", sub);

		expect(router.toJSON().entries).toEqual([
			{
				redirect: {
					match: {pattern: "/api/old/:id"},
					target: "/api/new/:id",
					status: 301,
				},
			},
			{route: {pattern: "/api/new/:id", method: "GET"}},
		]);
		const client = Router.fromJSON(JSON.stringify(router));
		expect(await redirectOf(client, "http://x.com/api/old/7")).toEqual({
			location: "http://x.com/api/new/7",
			status: 301,
		});
	});

	test("mounting at the root leaves redirects unchanged", async () => {
		const sub = new Router();
		sub.redirect("/old", "/new");
		const router = new Router();
		router.mount("/", sub);

		expect(await redirectOf(router, "http://x.com/old")).toEqual({
			location: "http://x.com/new",
			status: 301,
		});
	});

	test("an unanchored regex redirect is mounted too", async () => {
		const sub = new Router();
		sub.redirect(/old/, "/new");
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api/very/old")).toEqual({
			location: "http://x.com/api/new",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/old")).toBe(null);
	});

	test("a regex for the subrouter's root matches the bare mount path", async () => {
		const sub = new Router();
		sub.redirect(/^\/$/, "/home");
		const router = new Router();
		router.mount("/api", sub);

		expect(await redirectOf(router, "http://x.com/api")).toEqual({
			location: "http://x.com/api/home",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/api/")).toEqual({
			location: "http://x.com/api/home",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/api/x")).toBe(null);
	});

	test("nested mounts compose the base", async () => {
		const inner = new Router();
		inner.redirect(/^\/docs\/(.+)$/, "/guides/$1");
		const middle = new Router();
		middle.mount("/v1", inner);
		const router = new Router();
		router.mount("/api", middle);

		expect(router.toJSON().entries).toEqual([
			{
				redirect: {
					match: {source: "^\\/docs\\/(.+)$", flags: "", base: "/api/v1"},
					target: "/guides/$1",
					status: 301,
				},
			},
		]);
		const client = Router.fromJSON(JSON.stringify(router));
		for (const r of [router, client]) {
			expect(await redirectOf(r, "http://x.com/api/v1/docs/a")).toEqual({
				location: "http://x.com/api/v1/guides/a",
				status: 301,
			});
		}
	});
});

describe("Redirect edge cases", () => {
	test("a port in an absolute target is kept", async () => {
		const router = new Router();
		router.redirect("/old/:id", "http://localhost:8080/new/:id");
		expect(await redirectOf(router, "http://x.com/old/7")).toEqual({
			location: "http://localhost:8080/new/7",
			status: 301,
		});
	});

	test("relative targets resolve the same mounted or not", async () => {
		const build = (): Router => {
			const r = new Router();
			r.redirect("/a", "b");
			r.redirect(/^\/c\/(.*)$/, "x-$1");
			return r;
		};
		const router = new Router();
		router.mount("/api", build());

		expect(await redirectOf(build(), "http://x.com/a")).toEqual({
			location: "http://x.com/b",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/api/a")).toEqual({
			location: "http://x.com/api/b",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/api/c/foo")).toEqual({
			location: "http://x.com/api/c/x-foo",
			status: 301,
		});
	});

	test("a fallback redirect lets the rest of the chain run first", async () => {
		const router = new Router();
		router.redirect(/^\/(.+)\/$/, "/$1", {fallback: true});
		router.use("/private", () => new Response("unauthorized", {status: 401}));
		router.route("/thrown/*").get(async () => {
			throw new NotFound();
		});
		router.route("/returned/*").get(async () => {
			return new Response("missing", {status: 404});
		});
		router.route("/ok/*").get(async () => new Response("ok"));

		// Middleware declared after it answers first
		const denied = await router.handle(req("http://x.com/private/a/"));
		expect(denied.status).toBe(401);

		// A 404 from a matching route redirects, thrown or returned
		for (const path of ["/thrown/a/", "/returned/a/", "/nothing/"]) {
			expect([path, await redirectOf(router, `http://x.com${path}`)]).toEqual([
				path,
				{location: `http://x.com${path.slice(0, -1)}`, status: 301},
			]);
		}
		expect(await redirectOf(router, "http://x.com/ok/a/")).toBe(null);
	});

	test("a fallback redirect applies when a catch-all route answers 404", async () => {
		const {cors, trailingSlash} = await import("../src/middleware.js");
		const router = new Router();
		router.use(cors({origin: "*"}));
		router.use(trailingSlash("strip"));
		router.route("/about").get(async () => new Response("about"));
		router.route("/*").get(async () => {
			throw new NotFound();
		});

		const res = await router.handle(
			new Request("http://x.com/about/", {
				headers: {Origin: "http://other.com"},
			}),
		);
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/about");
		// Middleware declared before it still wraps the redirect
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

		const missing = await router.handle(req("http://x.com/missing"));
		expect(missing.status).toBe(404);
	});

	test("a fallback redirect yields to any matching route", async () => {
		const server = new Router();
		server.redirect("/docs/:page", "/guides/:page", {fallback: true});
		server.route("/docs/intro").get(async () => new Response("intro"));
		const client = Router.fromJSON(server.toJSON());

		const response = await server.handle(
			new Request("http://x.com/docs/intro"),
		);
		expect(await response.text()).toBe("intro");
		for (const router of [server, client]) {
			expect(await redirectOf(router, "http://x.com/docs/intro")).toBe(null);
			expect(await redirectOf(router, "http://x.com/docs/other")).toEqual({
				location: "http://x.com/guides/other",
				status: 301,
			});
		}
	});

	test("a redirect never points a request at itself", async () => {
		const router = new Router();
		router.redirect(/^\/c\/(.*)$/, "$1");
		router.route("/c/foo").get(async () => new Response("foo"));

		const response = await router.handle(new Request("http://x.com/c/foo"));
		expect(response.status).toBe(200);
	});

	describe("loops", () => {
		async function statusOf(
			router: Router,
			path: string,
			init?: RequestInit,
		): Promise<number> {
			const response = await router.handle(
				new Request("http://x.com" + path, init),
			);
			return response.status;
		}

		test("redirects that lead back to each other do not fire", async () => {
			const server = new Router();
			server.redirect("/a", "/b");
			server.redirect("/b", "/c");
			server.redirect("/c", "/a");
			server.redirect("/in", "/a");
			server.redirect("/fine", "/done");

			for (const router of [server, Router.fromJSON(server.toJSON())]) {
				for (const path of ["/a", "/b", "/c", "/in"]) {
					expect([path, await statusOf(router, path)]).toEqual([path, 404]);
				}
				expect(await statusOf(router, "/fine")).toBe(301);
			}
		});

		test("the query is part of the URL", async () => {
			const router = new Router();
			router.redirect("/a", "/b?step=1");
			router.redirect("/b", "/a?step=2");
			// /a -> /b?step=1 -> /a?step=2 -> /b?step=1
			expect(await statusOf(router, "/a")).toBe(404);

			const paged = new Router();
			paged.redirect("/list", "/list?page=1");
			expect(await statusOf(paged, "/list")).toBe(301);
			expect(await statusOf(paged, "/list?page=1")).toBe(404);
		});

		test("trailingSlash() modes that fight do not redirect", async () => {
			const router = new Router();
			router.use(trailingSlash("strip"));
			router.use(trailingSlash("add"));
			expect(await statusOf(router, "/foo")).toBe(404);
			expect(await statusOf(router, "/foo/")).toBe(404);
		});

		test("a route on the way ends a chain of fallback redirects", async () => {
			const fallback = new Router();
			fallback.redirect("/a", "/b", {fallback: true});
			fallback.redirect("/b", "/a", {fallback: true});
			fallback.route("/b").get(async () => new Response("b"));
			expect(await statusOf(fallback, "/a")).toBe(301);
		});

		test("a route that only answers another method does not end it", async () => {
			const router = new Router();
			router.route("/b").post(async () => new Response("b"));
			router.redirect("/a", "/b", {fallback: true});
			router.redirect("/b", "/a", {fallback: true});
			// A 301 is followed with GET, which the POST route does not answer
			expect(await statusOf(router, "/a", {method: "POST"})).toBe(404);

			const kept = new Router();
			kept.route("/b").post(async () => new Response("b"));
			kept.redirect("/a", "/b", {status: 308, fallback: true});
			kept.redirect("/b", "/a", {status: 308, fallback: true});
			expect(await statusOf(kept, "/a", {method: "POST"})).toBe(308);
			expect(await statusOf(kept, "/a")).toBe(404);
		});

		test("a redirect to another origin is not followed", async () => {
			const router = new Router();
			router.redirect("/a", "https://other.example/b");
			router.redirect("/b", "/a");
			expect(await statusOf(router, "/a")).toBe(301);
		});

		test("a long chain that does not loop still redirects", async () => {
			const router = new Router();
			for (let i = 0; i < 20; i++) {
				router.redirect(`/step${i}`, `/step${i + 1}`);
			}
			expect(await statusOf(router, "/step0")).toBe(301);
		});
	});

	test("the global and sticky flags do not change matching", async () => {
		const router = new Router();
		router.redirect(/\/old\/(.*)/g, "/new/$1");
		router.redirect(/^\/once$/y, "/twice");
		expect(await redirectOf(router, "http://x.com/old/abc")).toEqual({
			location: "http://x.com/new/abc",
			status: 301,
		});
		for (let i = 0; i < 3; i++) {
			expect(await redirectOf(router, "http://x.com/once")).toEqual({
				location: "http://x.com/twice",
				status: 301,
			});
		}
	});

	test("captures cannot send a same-origin target to another host", async () => {
		const {trailingSlash} = await import("../src/middleware.js");
		const build = (): Router => {
			const r = new Router();
			r.use(trailingSlash("strip"));
			r.redirect(/^\/go(\/.*)$/, "$1");
			r.redirect(/^\/to\/(.*)$/, "/$1");
			r.redirect("/p/:rest", "/:rest");
			return r;
		};
		const server = build();
		const client = Router.fromJSON(server.toJSON());
		for (const router of [server, client]) {
			for (const url of [
				"http://x.com//evil.com/",
				"http://x.com/go//evil.com",
				"http://x.com/to//evil.com",
				"http://x.com/to/%2Fevil.com",
				"http://x.com/p/%2F%2Fevil.com",
			]) {
				const res = await router.handle(req(url));
				const location = res.headers.get("Location");
				if (location !== null) {
					expect(new URL(location).origin).toBe("http://x.com");
				}
			}
		}

		const add = new Router();
		add.use(trailingSlash("add"));
		expect(await redirectOf(add, "http://x.com//evil.com")).toBeNull();
		expect(
			redirect(/^\/to\/(.*)$/, "/$1")(req("http://x.com/to//evil.com")),
		).toBeNull();
	});

	test("a target written as another origin may still leave", async () => {
		const router = new Router();
		router.redirect("/a/:id", "https://other.com/:id");
		router.redirect("/b/:id", "//cdn.other.com/:id");
		expect(await redirectOf(router, "http://x.com/a/1")).toEqual({
			location: "https://other.com/1",
			status: 301,
		});
		expect(await redirectOf(router, "http://x.com/b/2")).toEqual({
			location: "http://cdn.other.com/2",
			status: 301,
		});
	});

	test("captures cannot change the host of an absolute target", async () => {
		const build = (): Router => {
			const r = new Router();
			r.redirect(/^\/blog(.*)$/, "https://blog.example.com$1");
			r.redirect("/go:rest*", "https://new.example.com:rest");
			r.redirect("/cdn/:file", "//cdn.example.com/:file");
			r.redirect("/new/:path", "https://new.example.com/:path");
			return r;
		};
		const server = build();
		for (const router of [server, Router.fromJSON(server.toJSON())]) {
			for (const url of [
				"http://x.com/blog@evil.com",
				"http://x.com/blog.evil.com/x",
				"http://x.com/go@evil.com",
				"http://x.com/go.evil.com",
			]) {
				expect(await redirectOf(router, url)).toBeNull();
			}
			expect(await redirectOf(router, "http://x.com/blog/post")).toEqual({
				location: "https://blog.example.com/post",
				status: 301,
			});
			expect(await redirectOf(router, "http://x.com/new/a")).toEqual({
				location: "https://new.example.com/a",
				status: 301,
			});
			expect(await redirectOf(router, "http://x.com/cdn/a.js")).toEqual({
				location: "http://cdn.example.com/a.js",
				status: 301,
			});
		}
	});

	test("a scoped regex with alternation stays inside its prefix", async () => {
		const router = new Router();
		router.use("/api", redirect(/^\/api\/old|\/api\/legacy|\/legacy/, "/new"));
		expect(await redirectOf(router, "http://x.com/legacy")).toBeNull();
		expect(await redirectOf(router, "http://x.com/api/old")).toEqual({
			location: "http://x.com/new",
			status: 301,
		});
	});

	test("target names only substitute the pattern's own groups", async () => {
		const router = new Router();
		router.redirect("/a/:id", "/b/:id?x=:constructor");
		expect(await redirectOf(router, "http://x.com/a/1")).toEqual({
			location: "http://x.com/b/1?x=:constructor",
			status: 301,
		});
	});

	test("a redirect runs at its place in the middleware chain", async () => {
		const {trailingSlash} = await import("../src/middleware.js");
		const router = new Router();
		router.use(async function *(request) {
			const response: Response = yield request;
			response.headers.set("X-Seen", "yes");
			return response;
		});
		router.use(trailingSlash("strip"));
		router.redirect("/old", "/new");
		router.use(async function *(request) {
			const response: Response = yield request;
			response.headers.set("X-After", "yes");
			return response;
		});
		router.route("/a").get(async () => new Response("a"));
		for (const url of ["http://x.com/a/", "http://x.com/old"]) {
			const res = await router.handle(req(url));
			expect(res.status).toBe(301);
			expect(res.headers.get("X-Seen")).toBe("yes");
			expect(res.headers.get("X-After")).toBeNull();
		}
	});

	test("middleware declared after a redirect does not run when it redirects", async () => {
		const {cors} = await import("../src/middleware.js");
		const router = new Router();
		router.use(cors({origin: "*"}));
		router.use(redirect(/^\/about\/$/, "/about"));
		router.use(() => new Response("unauthorized", {status: 401}));
		router.route("/about").get(async () => new Response("about"));

		const res = await router.handle(
			new Request("http://x.com/about/", {
				headers: {Origin: "http://other.com"},
			}),
		);
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/about");
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

		const about = await router.handle(req("http://x.com/about"));
		expect(about.status).toBe(401);
	});

	test("a capture in the target's origin is rejected when created", () => {
		expect(() => redirect(/^\/u\/(\w+)$/, "https://$1.example.com/")).toThrow(
			"cannot use captures in its origin",
		);
		expect(() => redirect("/u/:name", "https://:name.example.com/")).toThrow(
			"cannot use captures in its origin",
		);
		expect(() =>
			redirect("/u/:name", "https://example.com:8080/u/:name"),
		).not.toThrow();
		expect(() =>
			redirect(/^\/u\/(\w+)$/, "https://example.com/$1"),
		).not.toThrow();
	});

	test("middleware that answers first still wins over a redirect", async () => {
		const router = new Router();
		router.use(() => new Response("denied", {status: 401}));
		router.redirect("/old", "/new");
		const res = await router.handle(req("http://x.com/old"));
		expect(res.status).toBe(401);
	});

	test("use(redirect()) mounts the same as .redirect()", async () => {
		const forms: Array<(sub: Router) => void> = [
			(sub) => sub.redirect(/^\/old$/, "/new"),
			(sub) => sub.use(redirect(/^\/old$/, "/new")),
			(sub) => sub.redirect("/old", "/new"),
			(sub) => sub.use(redirect("/old", "/new")),
		];
		for (const register of forms) {
			const sub = new Router();
			register(sub);
			const app = new Router();
			app.mount("/api", sub);
			for (const router of [app, Router.fromJSON(app.toJSON())]) {
				expect(await redirectOf(router, "http://x.com/api/old")).toEqual({
					location: "http://x.com/api/new",
					status: 301,
				});
				expect(await redirectOf(router, "http://x.com/old")).toBeNull();
			}
		}
	});

	test("a pattern redirect under a path prefix only fires under it", async () => {
		const router = new Router();
		router.use("/api", redirect("/:any/old", "/:any/new"));
		const client = Router.fromJSON(router.toJSON());
		for (const r of [router, client]) {
			expect(await redirectOf(r, "http://x.com/api/old")).toEqual({
				location: "http://x.com/api/new",
				status: 301,
			});
			expect(await redirectOf(r, "http://x.com/web/old")).toBeNull();
		}

		const sub = new Router();
		sub.use("/v1", redirect("/:any/old", "/:any/new"));
		const app = new Router();
		app.mount("/api", sub);
		expect(await redirectOf(app, "http://x.com/api/v1/old")).toEqual({
			location: "http://x.com/api/v1/new",
			status: 301,
		});
		expect(await redirectOf(app, "http://x.com/api/v2/old")).toBeNull();
	});

	test("redirects lists middleware redirects on server and client alike", async () => {
		const {trailingSlash} = await import("../src/middleware.js");
		const router = new Router();
		router.redirect("/old", "/new");
		router.use(trailingSlash("strip"));
		const client = Router.fromJSON(router.toJSON());
		expect(router.redirects).toEqual(client.redirects);
		expect(router.redirects.length).toBe(2);
	});

	test("mounting at the root keeps routes and middleware working", async () => {
		const sub = new Router();
		let ran = false;
		sub.use(async () => {
			ran = true;
			return null;
		});
		sub.route("/users").get(async () => new Response("users"));
		const router = new Router();
		router.mount("/", sub);

		const res = await router.handle(req("http://x.com/users"));
		expect(res.status).toBe(200);
		expect(ran).toBe(true);
		expect(router.routes.map((r) => r.pattern.pathname)).toEqual(["/users"]);
	});
});

describe("redirect()", () => {
	test("called directly, it returns the redirect or null", () => {
		const toNew = redirect("/old/:id", "/new/:id", {status: 302});
		const res = toNew(req("http://x.com/old/7?q=1"));
		expect(res?.status).toBe(302);
		expect(res?.headers.get("Location")).toBe("http://x.com/new/7?q=1");
		expect(toNew(req("http://x.com/other"))).toBe(null);
	});

	test("it can be called inside generator middleware", async () => {
		const router = new Router();
		router.use(async function *(request) {
			if (request.headers.get("X-Legacy")) {
				const response = redirect(/^\/(.*)$/, "/legacy/$1")(request);
				if (response) return response;
			}
			return yield request;
		});
		router.route("/page").get(async () => new Response("page"));

		expect((await router.handle(req("http://x.com/page"))).status).toBe(200);
		const legacy = await router.handle(
			new Request("http://x.com/page", {headers: {"X-Legacy": "1"}}),
		);
		expect(legacy.headers.get("Location")).toBe("http://x.com/legacy/page");
		expect(router.toJSON().entries).toEqual([
			{route: {pattern: "/page", method: "GET"}},
		]);
	});

	test("registered with use(), it is serialized in declaration order", async () => {
		const router = new Router();
		router.route("/kept").get(async () => new Response("kept"));
		router.use(redirect("/kept", "/elsewhere", {fallback: true}));
		router.route("/old").get(async () => new Response("shadowed"));
		router.use(redirect("/old", "/new"));

		expect((await router.handle(req("http://x.com/kept"))).status).toBe(200);
		expect(await redirectOf(router, "http://x.com/old")).toEqual({
			location: "http://x.com/new",
			status: 301,
		});
		const client = Router.fromJSON(JSON.stringify(router));
		expect(await redirectOf(client, "http://x.com/old")).toEqual({
			location: "http://x.com/new",
			status: 301,
		});
		expect(await redirectOf(client, "http://x.com/kept")).toBe(null);
	});
});
