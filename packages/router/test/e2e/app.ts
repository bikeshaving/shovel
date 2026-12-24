/**
 * The page side of the end-to-end tests: a client router from the server's
 * serialized routes, which sends each navigation's request on to the server
 * and puts the response in #view.
 */
import {type NavigationLike, Router} from "../../src/index.js";

declare const document: {getElementById(id: string): {textContent: string |
	null;} | null;};
declare const location: {pathname: string};

const state = globalThis as unknown as {
	__ROUTES__: string;

	/** One line per request, with the page's URL when it was made */
	__loads__: string[];

	/** One line per response rendered */
	__handled__: string[];

	/** Set to false by the server to turn precommit handlers off */
	__PRECOMMIT__?: boolean;

	/** Whether precommit handlers are in use */
	__precommit__: boolean;
};
state.__loads__ = [];
state.__precommit__ =
	state.__PRECOMMIT__ ?? "NavigationPrecommitController" in globalThis;

const router = Router.fromJSON(state.__ROUTES__);
router.use((request: Request) => {
	const url = new URL(request.url);
	state.__loads__.push(
		`${request.method} ${url.pathname}${url.search} from ${location.pathname}`,
	);
	// Tells the server to send the content without the document around it
	request.headers.set("X-Client", "1");
});
// A redirect decided on the client, by middleware
router.use((request: Request) =>
	new URL(request.url).pathname === "/shortcut"
		? Response.redirect(new URL("/posts/3", request.url), 302)
		: null,
);

if (!state.__precommit__) {
	// connect() looks for this to tell whether precommit handlers exist
	delete (globalThis as {NavigationPrecommitController?: unknown})
		.NavigationPrecommitController;
}

router.connect(
	(globalThis as {navigation?: NavigationLike}).navigation,
	async (response, {url, route, load}) => {
		if (!response.ok) {
			// Nothing to show here: let the server's own page take over
			load();
			return;
		}
		const text = await response.text();
		state.__handled__.push(url.pathname + url.search);
		document.getElementById("view")!.textContent =
			`${route.name ?? "unnamed"}: ${text}`;
	},
);
state.__handled__ = [];
