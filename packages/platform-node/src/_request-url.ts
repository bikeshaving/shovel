import type * as HTTP from "node:http";

import {BadRequest} from "@b9g/http-errors";

// A Host header is a hostname or IPv4 address, or a bracketed IPv6 literal,
// with an optional port. Anything else (e.g. "x/admin" or "x#") would let the
// client rewrite the pathname the handler sees.
const HOST_HEADER_RE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * Build the Web API request URL from a Node.js request.
 *
 * The authority comes only from the (validated) Host header, or from the
 * server's own address when Host is absent (HTTP/1.0). The request-target
 * only ever contributes a path and query.
 */
export function buildRequestURL(
	req: HTTP.IncomingMessage,
	fallbackHost: string,
	fallbackPort: number,
): URL {
	let authority = req.headers.host;
	if (authority === undefined || authority === "") {
		authority = fallbackHost.includes(":")
			? `[${fallbackHost}]:${fallbackPort}`
			: `${fallbackHost}:${fallbackPort}`;
	} else if (!HOST_HEADER_RE.test(authority)) {
		throw new BadRequest("Invalid Host header");
	}

	let target = req.url || "/";
	if (!target.startsWith("/")) {
		// Absolute-form (proxy-style) request-target: keep only path and query
		let absolute: URL;
		try {
			absolute = new URL(target);
		} catch (error) {
			throw new BadRequest("Invalid request target", {cause: error as Error});
		}
		if (absolute.protocol !== "http:" && absolute.protocol !== "https:") {
			throw new BadRequest("Invalid request target");
		}
		target = absolute.pathname + absolute.search;
	}

	let origin: URL;
	try {
		origin = new URL(`http://${authority}`);
	} catch (error) {
		throw new BadRequest("Invalid Host header", {cause: error as Error});
	}

	// Prefixing with "." keeps a target like "//evil.test/a" from being parsed
	// as a scheme-relative URL with its own authority.
	return new URL("." + target, origin);
}
