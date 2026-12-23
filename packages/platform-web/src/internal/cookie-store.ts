/**
 * Cookies for one request in a browser Service Worker.
 *
 * On a server, RequestCookieStore reads the request's Cookie header and writes
 * Set-Cookie headers. A browser shows a worker neither: `Cookie` is missing
 * from `event.request`, and `Set-Cookie` is dropped from a response the worker
 * makes. The browser's own CookieStore is the only way to its cookies.
 *
 * As on a server, a change is visible to the request that made it at once, and
 * to everything else only when that request has its response.
 */

import {
	RequestCookieStore,
	type CookieInit,
	type CookieList,
	type CookieListItem,
	type CookieStoreDeleteOptions,
	type CookieStoreGetOptions,
} from "@b9g/platform/runtime";
import {natives} from "./natives.js";

function getJar(): CookieStore {
	if (!natives.cookieStore) {
		throw new DOMException(
			"This browser gives Service Workers no access to cookies: " +
				"it has no CookieStore API",
			"NotSupportedError",
		);
	}
	return natives.cookieStore;
}

/** Undo the encoding that serializeCookie() applies on a server */
function decode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch (error) {
		// Something other than Shovel wrote this cookie
		if (error instanceof URIError) return text;
		throw error;
	}
}

function fromJar(cookie: CookieListItem): CookieListItem {
	return {
		...cookie,
		name: decode(cookie.name ?? ""),
		value: decode(cookie.value ?? ""),
	};
}

export class WebCookieStore extends RequestCookieStore {
	/** Names changed by this request, with the options of a deletion */
	#changed: Map<string, CookieStoreDeleteOptions | null>;

	constructor() {
		super();
		this.#changed = new Map();
	}

	override async get(
		nameOrOptions: string | CookieStoreGetOptions,
	): Promise<CookieListItem | null> {
		const name =
			typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions.name;
		if (!name || this.#changed.has(name)) {
			return super.get(nameOrOptions);
		}
		const cookie = await getJar().get(encodeURIComponent(name));
		return cookie ? fromJar(cookie) : null;
	}

	override async getAll(
		nameOrOptions?: string | CookieStoreGetOptions,
	): Promise<CookieList> {
		const name =
			typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions?.name;
		const stored = (await getJar().getAll())
			.map(fromJar)
			.filter(
				(cookie) =>
					(!name || cookie.name === name) && !this.#changed.has(cookie.name!),
			);
		return [...stored, ...(await super.getAll(nameOrOptions))];
	}

	override async set(
		nameOrOptions: string | CookieInit,
		value?: string,
	): Promise<void> {
		if (typeof nameOrOptions !== "string" && nameOrOptions.httpOnly) {
			throw new DOMException(
				`Cannot set the HttpOnly cookie "${nameOrOptions.name}": ` +
					"a browser Service Worker can only set cookies that scripts can read",
				"NotSupportedError",
			);
		}
		getJar();
		await super.set(nameOrOptions, value);
		this.#changed.set(
			typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions.name,
			null,
		);
	}

	override async delete(
		nameOrOptions: string | CookieStoreDeleteOptions,
	): Promise<void> {
		getJar();
		await super.delete(nameOrOptions);
		const options =
			typeof nameOrOptions === "string" ? {name: nameOrOptions} : nameOrOptions;
		this.#changed.set(options.name, options);
	}

	/**
	 * Always false, so that the runtime does not rebuild the response to add
	 * Set-Cookie headers, which the browser would drop. See commit().
	 */
	override hasChanges(): boolean {
		return false;
	}

	/** Write this request's changes to the browser's cookies */
	async commit(): Promise<void> {
		const changed = [...this.#changed];
		for (const [name, deletion] of changed) {
			const cookie = await super.get(name);
			const encoded = encodeURIComponent(name);
			if (cookie) {
				await getJar().set({
					name: encoded,
					value: encodeURIComponent(cookie.value ?? ""),
					path: cookie.path ?? "/",
					sameSite: cookie.sameSite ?? "strict",
					expires: cookie.expires ?? null,
					domain: cookie.domain ?? null,
					partitioned: cookie.partitioned ?? false,
				});
			} else {
				await getJar().delete({...deletion, name: encoded});
			}
		}
		this.#changed.clear();
		this.clearChanges();
	}
}
