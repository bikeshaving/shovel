/**
 * The parts of the WPT server that tests in this package ask for, answered
 * in-process: no socket, no port, no Python.
 *
 * A test's `fetch()` of a web-platform.test URL comes here (see child.ts).
 * Files are served from the checkout. The few Python handlers the tests call
 * are ported below, and `?pipe=` supports the pipes they use. Anything else
 * is a 404, so a test that needs more of the server fails rather than being
 * told something untrue.
 */

import {existsSync, readFileSync, statSync} from "node:fs";
import {extname, join} from "node:path";

export const HOST = "web-platform.test";
export const ORIGIN = `https://${HOST}`;

/** Paths the WPT server routes somewhere other than the file of that name */
const ROUTES: Record<string, string> =
	{"/resources/WebIDLParser.js": "/resources/webidl2/lib/webidl2.js"};

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".json": "application/json",
	".txt": "text/plain",
	".idl": "text/plain",
};

/** `{{host}}` and friends, as wptserve fills them into `.sub.` files */
const SUBSTITUTIONS: Record<string, string> = {
	host: HOST,
	"ports[http][0]": "80",
	"ports[http][1]": "81",
	"ports[https][0]": "443",
	"ports[https][1]": "444",
	"domains[www]": `www.${HOST}`,
	"domains[www1]": `www1.${HOST}`,
	"domains[www2]": `www2.${HOST}`,
	"hosts[alt][]": `not-${HOST}`,
	"hosts[alt][www2]": `www2.not-${HOST}`,
};

/** Whether a URL is one the WPT server would answer */
export function isServed(url: URL): boolean {
	return url.hostname === HOST || url.hostname.endsWith(`.${HOST}`);
}

/** The text of a file in the checkout, as the server would send it */
export function readServed(root: string, path: string): string {
	const text = readFileSync(join(root, ROUTES[path] ?? path), "utf8");
	if (!/\.sub\./.test(path)) return text;
	return text.replace(/\{\{([^}]+)\}\}/g, (whole, key: string) => {
		return SUBSTITUTIONS[key.trim()] ?? whole;
	});
}

type Handler = (url: URL, request: Request) => Response;

let varyCookie: string | null = null;

/** Ports of the `.py` handlers, by path */
const HANDLERS: Record<string, Handler> = {
	"/service-workers/cache-storage/resources/fetch-status.py"(url) {
		const status = Number(url.searchParams.get("status"));
		// Response refuses a body with these, and a 206 needs nothing else
		return new Response(null, {status});
	},
	"/service-workers/cache-storage/resources/vary.py"(url) {
		if (url.searchParams.has("clear-vary-value-override-cookie")) {
			varyCookie = null;
			return new Response("vary cookie cleared");
		}
		const override = url.searchParams.get("set-vary-value-override-cookie");
		if (override) {
			varyCookie = override;
			return new Response("vary cookie set");
		}
		const vary = varyCookie ?? url.searchParams.get("vary");
		const headers = new Headers();
		if (vary) headers.set("vary", vary);
		return new Response("vary response", {headers});
	},
};

/** `?pipe=status(206)|header(Name,value)|slice(null,1)` */
function applyPipes(
	pipes: string,
	response: Response,
	body: Uint8Array,
): Response {
	let status = response.status;
	const headers = new Headers(response.headers);
	for (const pipe of pipes.split("|")) {
		const match = /^(\w+)\((.*)\)$/.exec(pipe.trim());
		if (!match) return new Response(`bad pipe: ${pipe}`, {status: 500});
		const args = match[2].split(",").map((arg) => arg.trim());
		switch (match[1]) {
			case "status":
				status = Number(args[0]);
				break;
			case "header":
				headers.set(args[0], args.slice(1).join(","));
				break;
			case "slice": {
				const [start, end] = args.map((arg) =>
					arg === "null" || arg === "" ? undefined : Number(arg),
				);
				body = body.slice(start ?? 0, end);
				break;
			}
			default:
				return new Response(`unsupported pipe: ${pipe}`, {status: 500});
		}
	}
	return new Response(body, {status, headers});
}

/** Answer a request the way the WPT server would, or with a 404. */
export async function serve(root: string, request: Request): Promise<Response> {
	const url = new URL(request.url);
	const path = decodeURIComponent(url.pathname);
	let response: Response;
	let body: Uint8Array;
	const handler = HANDLERS[path];
	if (handler) {
		response = handler(url, request);
		body = new Uint8Array(await response.clone().arrayBuffer());
	} else {
		const file = join(root, ROUTES[path] ?? path);
		if (path.includes("..") || !existsSync(file) || !statSync(file).isFile()) {
			return new Response("not found", {status: 404});
		}
		body = new TextEncoder().encode(readServed(root, path));
		const type = CONTENT_TYPES[extname(path)] ?? "application/octet-stream";
		response = new Response(body, {headers: {"content-type": type}});
	}
	const pipes = url.searchParams.get("pipe");
	const result = pipes ? applyPipes(pipes, response, body) : response;
	return withURL(result, url.href);
}

// A fetched response knows where it came from, and so do its clones; one made
// with `new Response()` has no way to be told, and the runtime's `url` getter
// cannot be replaced. So the URL is an own property that clone() carries over.
const urls = new WeakMap<Response, string>();

function withURL(response: Response, url: string): Response {
	urls.set(response, url);
	Object.defineProperty(response, "url", {value: url, configurable: true});
	return response;
}

const nativeClone = Response.prototype.clone;
Response.prototype.clone = function clone(this: Response) {
	const copy = nativeClone.call(this);
	const url = urls.get(this);
	return url === undefined ? copy : withURL(copy, url);
};
