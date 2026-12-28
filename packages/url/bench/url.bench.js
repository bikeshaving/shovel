/**
 * Benchmark against the runtime's own URL and URLSearchParams.
 *
 * Usage: bun bench/url.bench.js, or node bench/url.bench.js after a build.
 */

import {bench, group, run, do_not_optimize as use} from "mitata";

const shovel = await (typeof Bun === "undefined"
	? import("../dist/src/index.js")
	: import("../src/index.ts"));
const native = {
	URL: globalThis.URL,
	URLSearchParams: globalThis.URLSearchParams,
};

const REQUEST = "http://localhost:3000/api/posts/123?format=json&page=1";
const INPUTS = {
	"request URL": [REQUEST],
	"origin only": ["https://example.com"],
	"with base": ["/api/posts/123?format=json", "https://example.com/"],
	"needs normalizing": ["HTTPS://User@Example.com:443/a/../b c?q=é#top"],
	"international domain": ["https://bücher.example/straße"],
};
const QUERY = "q=hello+world&page=2&sort=date&tag=a%20b&tag=c";

function compare(name, make) {
	group(name, () => {
		bench("Shovel", make(shovel));
		bench("native", make(native));
	});
}

for (const [name, args] of Object.entries(INPUTS)) {
	compare(`new URL(): ${name}`, ({URL}) => () => use(new URL(...args)));
}
compare("new URL() and read pathname", ({URL}) =>
	() => use(new URL(REQUEST).pathname),
);
compare("new URL() and searchParams.get()", ({URL}) =>
	() => use(new URL(REQUEST).searchParams.get("page")),
);
compare("read pathname again", ({URL}) => {
	const url = new URL(REQUEST);
	return () => use(url.pathname);
});
compare("URL.canParse()", ({URL}) => () => use(URL.canParse(REQUEST)));
compare("set pathname and read href", ({URL}) => {
	const url = new URL(REQUEST);
	return () => {
		url.pathname = "/other";
		return use(url.href);
	};
});
compare("new URLSearchParams()", ({URLSearchParams}) =>
	() => use(new URLSearchParams(QUERY)),
);
compare("URLSearchParams get()", ({URLSearchParams}) => {
	const params = new URLSearchParams(QUERY);
	return () => use(params.get("tag"));
});
compare("URLSearchParams toString()", ({URLSearchParams}) => {
	const params = new URLSearchParams(QUERY);
	return () => use(params.toString());
});

await run();
