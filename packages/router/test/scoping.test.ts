import {test, expect, describe} from "bun:test";
import {redirect, Router} from "../src/index.js";
import {trailingSlash} from "../src/middleware.js";

const auth = (request: Request) =>
	request.headers.get("x-auth") ? null : new Response("denied", {status: 401});

const secret = () => new Response("secret");

async function statusOf(router: Router, path: string): Promise<number> {
	const res = await router.handle(new Request("http://x.com" + path));
	return res.status;
}

describe("Middleware path prefixes", () => {
	test("a trailing slash on the prefix still covers paths under it", async () => {
		const router = new Router();
		router.use("/admin/", auth);
		router.route("/admin").get(secret);
		router.route("/admin/users").get(secret);
		router.route("/administrator").get(secret);

		expect(await statusOf(router, "/admin/users")).toBe(401);
		expect(await statusOf(router, "/admin")).toBe(401);
		expect(await statusOf(router, "/administrator")).toBe(200);
		expect(router.middlewares[0].pathPrefix).toBe("/admin");
	});

	test("a prefix without a leading slash is normalized", async () => {
		const router = new Router();
		router.use("admin", auth);
		router.route("/admin/users").get(secret);

		expect(await statusOf(router, "/admin/users")).toBe(401);
	});

	test('the prefix "/" applies to every path', async () => {
		const router = new Router();
		router.use("/", auth);
		router.route("/users").get(secret);

		expect(await statusOf(router, "/users")).toBe(401);
		expect(router.middlewares[0].pathPrefix).toBe(undefined);
	});

	test("a parameterized prefix covers the paths it matches", async () => {
		const router = new Router();
		router.use("/users/:id", auth);
		router.route("/users/:id").get(secret);
		router.route("/users/:id/posts").get(secret);
		router.route("/users").get(secret);

		expect(await statusOf(router, "/users/42")).toBe(401);
		expect(await statusOf(router, "/users/42/posts")).toBe(401);
		expect(await statusOf(router, "/users")).toBe(200);
	});

	test("a parameterized prefix still matches on segment boundaries", async () => {
		const router = new Router();
		router.use("/files/:id(\\d+)", auth);
		router.route("/files/:name").get(secret);
		router.route("/files/:name/raw").get(secret);

		expect(await statusOf(router, "/files/12")).toBe(401);
		expect(await statusOf(router, "/files/12/raw")).toBe(401);
		expect(await statusOf(router, "/files/12abc")).toBe(200);
	});

	test("a non-ASCII prefix matches the encoded request path", async () => {
		const router = new Router();
		router.use("/café", auth);
		router.route("/café/menu").get(secret);

		expect(await statusOf(router, "/café/menu")).toBe(401);
	});

	test("an invalid prefix pattern throws when registered", () => {
		const router = new Router();
		expect(() => router.use("/a/:id/:id", auth)).toThrow();
	});
});

describe("Mounting at a parameterized path", () => {
	test("subrouter middleware runs under a param mount path", async () => {
		const sub = new Router();
		sub.use(auth);
		sub.route("/x").get(secret);
		const router = new Router();
		router.mount("/:tenant", sub);

		expect(await statusOf(router, "/acme/x")).toBe(401);
	});

	test("subrouter prefixed middleware runs under a param mount path", async () => {
		const sub = new Router();
		sub.use("/admin", auth);
		sub.route("/admin/x").get(secret);
		sub.route("/public").get(secret);
		const router = new Router();
		router.mount("/:tenant", sub);

		expect(await statusOf(router, "/acme/admin/x")).toBe(401);
		expect(await statusOf(router, "/acme/public")).toBe(200);
	});

	test("trailingSlash() in a subrouter works under a param mount path", async () => {
		const sub = new Router();
		sub.use(trailingSlash("strip"));
		sub.route("/docs").get(secret);
		const router = new Router();
		router.mount("/:tenant", sub);

		const res = await router.handle(new Request("http://x.com/acme/docs/"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/acme/docs");
	});

	test("a scoped regexp redirect keeps its captures under a param prefix", async () => {
		const router = new Router();
		router.use("/:tenant", trailingSlash("strip"));
		router.route("/acme/docs").get(secret);

		const res = await router.handle(new Request("http://x.com/acme/docs/"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/acme/docs");
		// The serialized router behaves the same
		const client = Router.fromJSON(JSON.stringify(router));
		const res2 = await client.handle(new Request("http://x.com/acme/docs/"));
		expect(res2.headers.get("Location")).toBe("http://x.com/acme/docs");
	});
});

describe("Changing a router after mounting it", () => {
	test("adding middleware to a mounted router throws", () => {
		const sub = new Router();
		sub.route("/x").get(secret);
		const router = new Router();
		router.mount("/admin", sub);

		expect(() => sub.use(auth)).toThrow(/after it has been mounted/);
		expect(() => sub.use("/x", auth)).toThrow(/after it has been mounted/);
	});

	test("adding routes or redirects to a mounted router throws", () => {
		const sub = new Router();
		const builder = sub.route("/x");
		const router = new Router();
		router.mount("/admin", sub);

		expect(() => builder.get(secret)).toThrow(/after it has been mounted/);
		expect(() => sub.route("/y").get(secret)).toThrow(
			/after it has been mounted/,
		);
		expect(() => sub.redirect("/a", "/b")).toThrow(/after it has been mounted/);
		expect(() => sub.mount("/inner", new Router())).toThrow(
			/after it has been mounted/,
		);
	});

	test("a mounted router can still be mounted again", async () => {
		const sub = new Router();
		sub.use(auth);
		sub.route("/x").get(secret);
		const router = new Router();
		router.mount("/v1", sub);
		router.mount("/v2", sub);

		expect(await statusOf(router, "/v1/x")).toBe(401);
		expect(await statusOf(router, "/v2/x")).toBe(401);
	});

	test("a mount that throws leaves both routers unchanged", async () => {
		const sub = new Router();
		sub.use(auth);
		sub.redirect("https://a.com/x", "/y");
		const router = new Router();

		expect(() => router.mount("/api", sub)).toThrow(/only path patterns/);
		expect(router.middlewares).toEqual([]);
		expect(router.routes).toEqual([]);
		expect(await statusOf(router, "/api/z")).toBe(404);
		expect(() => sub.route("/y").get(secret)).not.toThrow();
	});
});

describe("Regex redirects under a parameterized prefix", () => {
	test("numbered back-references are refused", () => {
		const router = new Router();
		expect(() =>
			router.use("/:t", redirect(/^\/\w+\/(\w+)\/\1$/, "/x/$1")),
		).toThrow(/numbered back-references/);
	});

	test("named back-references still work", async () => {
		const router = new Router();
		router.use("/:t", redirect(/^\/\w+\/(?<w>\w+)\/\k<w>$/, "/x/$1"));
		const res = await router.handle(new Request("http://x.com/t/a/a"));
		expect(res.status).toBe(301);
		expect(res.headers.get("Location")).toBe("http://x.com/x/a");
		expect(await statusOf(router, "/t/a/b")).toBe(404);
	});
});

describe("Param names in the radix tree", () => {
	const params = (_request: Request, context: {params: unknown}) =>
		Response.json(context.params);

	test("sibling routes keep their own param names", async () => {
		const router = new Router();
		router.route("/orgs/:org/settings").get(params);
		router.route("/orgs/:user/profile").get(params);

		const settings = await router.handle(
			new Request("http://x.com/orgs/acme/settings"),
		);
		expect(await settings.json()).toEqual({org: "acme"});
		const profile = await router.handle(
			new Request("http://x.com/orgs/bob/profile"),
		);
		expect(await profile.json()).toEqual({user: "bob"});
	});

	test("match() names params for the matched route", () => {
		const router = new Router();
		router.route("/orgs/:org/settings").get(params);
		router.route("/orgs/:user/profile").get(params);

		expect(router.match("/orgs/bob/profile")).toEqual({
			params: {user: "bob"},
			methods: ["GET"],
			name: undefined,
			pattern: "/orgs/:user/profile",
		});
		expect(router.match("/orgs/acme/settings")?.params).toEqual({
			org: "acme",
		});
	});

	test("each route keeps its param names, and match() lists every method", async () => {
		const router = new Router();
		router.route("/items/:id").get(params);
		router.route("/items/:slug").post(params);

		const res = await router.handle(
			new Request("http://x.com/items/a", {method: "POST"}),
		);
		expect(await res.json()).toEqual({slug: "a"});
		expect(router.match("/items/a")).toEqual({
			params: {id: "a"},
			methods: ["GET", "POST"],
			name: undefined,
			pattern: "/items/:id",
		});
	});

	test("wildcards still capture alongside params", async () => {
		const router = new Router();
		router.route("/repos/:owner/*").get(params);

		const res = await router.handle(new Request("http://x.com/repos/me/a/b"));
		expect(await res.json()).toEqual({owner: "me", "0": "a/b"});
	});
});

describe("Prefixes that start with an optional group", () => {
	const get = async (router: Router, path: string) =>
		(await router.handle(new Request("http://x.com" + path))).status;

	test.each([
		[
			"{/:lang}?/admin",
			"{/:lang}?/admin/users",
			["/admin/users", "/en/admin/users"],
		],
		["{/v1}?/admin", "/admin/users", ["/admin/users"]],
		["{/admin}", "/admin/users", ["/admin/users"]],
	])("use(%p) covers %p", async (prefix, route, paths) => {
		const router = new Router();
		router.use(prefix, auth);
		router.route(route).get(secret);
		for (const path of paths) {
			expect(await get(router, path)).toBe(401);
		}
	});

	test("mount() serves and protects both forms", async () => {
		const sub = new Router();
		sub.use(auth);
		sub.route("/").get(secret);
		sub.route("/users").get(secret);
		const router = new Router();
		router.mount("{/:lang}?", sub);
		for (const path of ["/", "/en", "/users", "/en/users"]) {
			expect(await get(router, path)).toBe(401);
			const allowed = await router.handle(
				new Request("http://x.com" + path, {headers: {"x-auth": "1"}}),
			);
			expect(allowed.status).toBe(200);
		}
	});

	test("a URL is refused as a prefix or a route", () => {
		const router = new Router();
		expect(() => router.use("https://x.com/admin", auth)).toThrow("not a URL");
		expect(() => router.mount("https://x.com/admin", new Router())).toThrow(
			"not a URL",
		);
		expect(() => router.route("https://x.com/admin").get(secret)).toThrow(
			"not a URL",
		);
		expect(router.routes).toEqual([]);
		expect(router.middlewares).toEqual([]);
	});
});

describe("Params in middleware under a prefix", () => {
	const url = "http://x.com/users/victim/posts/attacker";

	test("are the prefix's own, and the handler's are the route's", async () => {
		const seen: unknown[] = [];
		const router = new Router();
		router.use("/users/:id", (_request, context) => {
			seen.push({...context.params});
			(context as any).user = context.params.id;
			return null;
		});
		router.use("/users/:id", async function* (request, context) {
			seen.push(context.params.id);
			const response: Response = yield request;
			seen.push(context.params.id);
			return response;
		});
		router
			.route("/users/:userId/posts/:id")
			.get((_request, context) =>
				Response.json({...context.params, user: (context as any).user}),
			);
		const response = await router.handle(new Request(url));
		expect(await response.json()).toEqual({
			userId: "victim",
			id: "attacker",
			user: "victim",
		});
		expect(seen).toEqual([
			{userId: "victim", id: "victim"},
			"victim",
			"victim",
		]);
	});

	test("an optional param that matched nothing isn't filled by the route's", async () => {
		let id: string | undefined = "unset";
		const router = new Router();
		router.use("/users{/:id(\\d+)}?", (_request, context) => {
			id = context.params.id;
			return null;
		});
		router.route("/users/:id").get(secret);
		await router.handle(new Request("http://x.com/users/abc"));
		expect(id).toBeUndefined();
	});

	test("a param mount path reaches the subrouter's middleware", async () => {
		let org: string | undefined;
		const sub = new Router();
		sub.use((_request, context) => {
			org = context.params.org;
			return null;
		});
		const router = new Router();
		router.mount("/orgs/:org", sub);
		await router.handle(new Request("http://x.com/orgs/acme/missing"));
		expect(org).toBe("acme");
	});
});
