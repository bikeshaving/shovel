import {Router} from "@b9g/router";
import {assets} from "@b9g/assets/middleware";
import styles from "./style.css" with {assetBase: "/assets/"};
import {version} from "./version.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const router = new Router();
router.use(assets());

router.route("/").get(
	() =>
		new Response(
			`<!doctype html><title>${version}</title>
<link rel="stylesheet" href="${styles}">
<h1>version ${version}</h1>`,
			{headers: {"Content-Type": "text/html"}},
		),
);

router.route("/state").get(async () => {
	const cache = await self.caches.open("state");
	const events = [];
	for (const name of ["install", "activate"]) {
		const response = await cache.match(`/${version}/${name}`);
		events.push(`${name}:${response ? await response.text() : 0}`);
	}
	return Response.json({version, events, caches: await self.caches.keys()});
});

// The app asks itself
router.route("/self").get(async () => {
	const response = await fetch("/state");
	return Response.json({version: (await response.json()).version});
});

router.route("/broken").get(async () => {
	throw new Error("broken on purpose");
});

// The network's response has followed a redirect
router
	.route("/proxied")
	.get((request) => fetch(new URL("/moved.html", request.url)));

// How a handler behind middleware reaches the request's cookies
const cookies = new WeakMap();
router.route("/cookies").get(async (request) => {
	const cookieStore = cookies.get(request);
	await cookieStore.set("from", "router");
	return Response.json(await cookieStore.get("from"));
});

/** Work that goes on after the response */
async function background() {
	await sleep(300);
	const cache = await self.caches.open("state");
	await cache.put("/background", new Response("done"));
}

/** What a request sees of its own context, before and after waiting */
async function context(event, id) {
	const before = self.cookieStore === event.cookieStore;
	await event.cookieStore.set(id, `value-of-${id}`);
	await sleep(200);
	let after;
	try {
		after = self.cookieStore === undefined ? "undefined" : "available";
	} catch (error) {
		after = error.name;
	}
	const cookies = await event.cookieStore.getAll();
	return Response.json({
		before,
		after,
		cookies: cookies.map((cookie) => `${cookie.name}=${cookie.value}`),
	});
}

async function count(name) {
	const cache = await self.caches.open("state");
	const key = `/${version}/${name}`;
	const previous = await cache.match(key);
	const runs = previous ? Number(await previous.text()) : 0;
	await cache.put(key, new Response(String(runs + 1)));
}

self.addEventListener("install", (event) => {
	event.waitUntil(count("install"));
});

self.addEventListener("activate", (event) => {
	event.waitUntil(count("activate"));
});

self.addEventListener("message", (event) => {
	event.source.postMessage(`${version} got ${event.data}`);
});

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.pathname === "/background") {
		event.waitUntil(background());
		event.respondWith(new Response("started"));
	} else if (url.pathname.startsWith("/context/")) {
		event.respondWith(context(event, url.pathname.split("/").at(-1)));
	} else if (url.pathname !== "/from-the-network.txt") {
		cookies.set(event.request, event.cookieStore);
		event.respondWith(router.handle(event.request));
	}
});
