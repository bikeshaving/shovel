/**
 * Client-side navigation for a Router, built on the Navigation API.
 *
 * The router decides, from its routes and redirects alone, whether a
 * navigation is the page's to handle. Everything it has no answer for is
 * left to the browser, which loads the page from the server as usual.
 *
 * A navigation the page handles is a request the router answers:
 * router.handle() runs its middleware, a route with no handler of its own
 * is sent on to the server, and the response is given to a render callback.
 *
 * There is no History API fallback. Where `window.navigation` is missing,
 * `listen()` does nothing and every navigation is an ordinary page load;
 * load a Navigation API polyfill first to change that.
 */

import type {RouteMatch, Router} from "./index.js";

/**
 * The parts of the Navigation API's `NavigateEvent` this module uses.
 * A real `NavigateEvent` fits it.
 */
export interface NavigateEventLike {
	readonly canIntercept: boolean;
	readonly cancelable: boolean;
	readonly hashChange: boolean;
	readonly downloadRequest: string | null;
	readonly formData: FormData | null;
	readonly navigationType: string;
	readonly destination: {readonly url: string};
	readonly signal: AbortSignal;
	readonly info?: unknown;
	preventDefault(): void;
	intercept(options?: {
		precommitHandler?: (controller: PrecommitControllerLike) => Promise<void>;
		handler?: () => Promise<void>;
	}): void;
}

/**
 * The part of `NavigationPrecommitController` this module uses.
 */
export interface PrecommitControllerLike {
	redirect(url: string): void;
}

/**
 * The parts of `window.navigation` this module uses.
 * The real `window.navigation` fits it.
 */
export interface NavigationLike {
	addEventListener(
		type: "navigate",
		listener: (event: NavigateEventLike) => void,
	): void;
	removeEventListener(
		type: "navigate",
		listener: (event: NavigateEventLike) => void,
	): void;
	navigate(url: string, options?: {history?: string; info?: unknown}): unknown;
	reload(): unknown;
}

/**
 * A navigation the router matched to a route, and has a response for
 */
export interface ClientNavigation {
	/** The URL being shown: where a followed redirect ended up, if there was one */
	url: URL;
	/** The route that matches `url`, with its params and name */
	route: RouteMatch;
	/** The request the router answered */
	request: Request;
	/** Aborts when the navigation is superseded or stopped */
	signal: AbortSignal;
	/** The navigate event that committed the URL */
	event: NavigateEventLike;
	/**
	 * Give up and load this URL from the server as a whole document, for a
	 * response the page cannot show, such as an error or something that is
	 * not HTML. It is a GET, even where the navigation was a form POST.
	 */
	load(): void;
}

export interface ListenOptions {
	/** Defaults to `window.navigation` */
	navigation?: NavigationLike;
	/**
	 * Sends a request on to the server, for a route with no handler of its
	 * own. Defaults to `fetch`.
	 */
	fetch?: (request: Request) => Response | Promise<Response>;
	/**
	 * Whether the browser can hold a navigation's URL back with a precommit
	 * handler. Detected by default. Without one the navigation is cancelled
	 * and started again once its response is in, which comes to the same
	 * thing.
	 */
	precommit?: boolean;
}

/** A response, and the request, URL and route it belongs to */
interface Loaded {
	response: Response;
	request: Request;
	url: URL;
	route: RouteMatch;
}

/**
 * Handle navigations with `router`.
 *
 * For a navigation that matches one of the router's routes, a request is
 * made and passed to `router.handle()`, so the router's middleware runs. A
 * route with no handler, as on a router from `Router.fromJSON()`, is sent
 * on to the server. `render` is then called with the response.
 *
 * The URL changes once the response is in, so a redirect never shows the
 * URL it came from. Back and forward are the exception: the browser has
 * changed the URL before the request is made.
 *
 * The router's own redirects are applied without a request. The browser
 * handles everything else as usual: other origins, downloads, hash changes,
 * reloads, and any URL the router has no route or redirect for.
 *
 * Returns a function that stops listening.
 */
export function listen(
	router: Router,
	render: (
		response: Response,
		navigation: ClientNavigation,
	) => void | Promise<void>,
	options: ListenOptions = {},
): () => void {
	const navigation =
		options.navigation ??
		(globalThis as {navigation?: NavigationLike}).navigation;
	if (!navigation) {
		return () => {};
	}
	const forward = options.fetch ?? ((request: Request) => fetch(request));
	const precommit =
		options.precommit ?? "NavigationPrecommitController" in globalThis;

	/** Responses whose navigations were started again to commit, by `info` */
	const restarted = new WeakMap<object, Loaded>();
	/** The request of a cancelled navigation that has yet to be started again */
	let waiting: AbortController | null = null;

	/**
	 * Answer a navigation: a response to show, or a URL to go to instead.
	 * It does not throw, as router.handle() turns errors into responses.
	 */
	const load = async (
		url: URL,
		route: RouteMatch,
		event: NavigateEventLike,
		signal: AbortSignal,
	): Promise<Loaded | string> => {
		const request = new Request(url, {
			method: event.formData ? "POST" : "GET",
			body: event.formData,
			signal,
		});
		const response = await router.handle(request, {forward});

		// A redirect from the router's own middleware or handlers
		const location =
			response.status >= 300 && response.status < 400
				? response.headers.get("Location")
				: null;
		if (location !== null) {
			return new URL(location, url).href;
		}

		// A redirect from the server, which fetch has already followed
		if (response.redirected && response.url) {
			const to = new URL(response.url);
			const resolution = to.origin === url.origin ? router.resolve(to) : null;
			if (!resolution?.route) {
				// Not a page this router knows: the browser can load it
				return to.href;
			}
			return {response, request, url: to, route: resolution.route};
		}
		return {response, request, url, route};
	};

	const show = async (
		loaded: Loaded,
		event: NavigateEventLike,
	): Promise<void> => {
		await render(loaded.response, {
			url: loaded.url,
			route: loaded.route,
			request: loaded.request,
			signal: event.signal,
			event,
			load() {
				// The URL has changed by now, and reloads are not handled here.
				// A superseded navigation no longer owns the URL.
				if (!event.signal.aborted) {
					navigation.reload();
				}
			},
		});
	};

	/** Start a navigation for a response that is already in */
	const restart = (loaded: Loaded, history: string): void => {
		const info = {};
		restarted.set(info, loaded);
		navigation.navigate(loaded.url.href, {history, info});
	};

	const onNavigate = (event: NavigateEventLike): void => {
		if (event.downloadRequest !== null) {
			return;
		}
		// Any other navigation supersedes one still waiting on its response
		waiting?.abort();
		waiting = null;

		const loaded =
			typeof event.info === "object" && event.info !== null
				? restarted.get(event.info)
				: undefined;
		if (loaded) {
			restarted.delete(event.info as object);
			if (event.canIntercept) {
				event.intercept({handler: () => show(loaded, event)});
			}
			return;
		}

		if (
			!event.canIntercept ||
			event.hashChange ||
			// A reload asks for the document again, scripts and styles included
			event.navigationType === "reload"
		) {
			return;
		}
		const url = new URL(event.destination.url);
		const resolution = router.resolve(url, event.formData ? "POST" : "GET");
		if (!resolution) {
			return;
		}

		const {redirect, route} = resolution;
		if (redirect) {
			// Start over at the redirect's target. Where this navigation can be
			// cancelled, the URL it asked for never gets a history entry; a
			// back or forward cannot be, so its entry is replaced instead.
			const history =
				!event.cancelable || event.navigationType === "replace"
					? "replace"
					: "auto";
			if (event.cancelable) {
				event.preventDefault();
			}
			navigation.navigate(redirect.location, {history, info: event.info});
			return;
		}

		// A back or forward cannot be held or started again, so its URL
		// changes first and a redirect replaces the entry it landed on.
		if (event.navigationType === "traverse" || !event.cancelable) {
			event.intercept({
				handler: async () => {
					const result = await load(url, route, event, event.signal);
					if (event.signal.aborted) {
						return;
					}
					if (typeof result === "string") {
						navigation.navigate(result, {history: "replace"});
					} else if (result.url !== url) {
						restart(result, "replace");
					} else {
						await show(result, event);
					}
				},
			});
			return;
		}

		const history = event.navigationType === "replace" ? "replace" : "auto";
		if (precommit) {
			let result: Loaded | undefined;
			event.intercept({
				precommitHandler: async (controller) => {
					const answer = await load(url, route, event, event.signal);
					if (event.signal.aborted) {
						return;
					}
					if (typeof answer === "string") {
						// Supersedes this navigation, which then never commits
						navigation.navigate(answer, {history});
						return;
					}
					if (answer.url !== url) {
						controller.redirect(answer.url.href);
					}
					result = answer;
				},
				handler: async () => {
					if (result) {
						await show(result, event);
					}
				},
			});
			return;
		}

		// No precommit handler: cancel, and navigate once the response is in
		event.preventDefault();
		const controller = new AbortController();
		waiting = controller;
		load(url, route, event, controller.signal)
			.then((result) => {
				if (controller.signal.aborted) {
					return;
				}
				waiting = null;
				if (typeof result === "string") {
					navigation.navigate(result, {history});
				} else {
					restart(result, history);
				}
			})
			.catch((error) => {
				(globalThis as {reportError?: (error: unknown) => void}).reportError?.(
					error,
				);
			});
	};

	navigation.addEventListener("navigate", onNavigate);
	return () => {
		navigation.removeEventListener("navigate", onNavigate);
		waiting?.abort();
		waiting = null;
	};
}
