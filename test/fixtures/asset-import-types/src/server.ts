// Type assertions for asset imports. A failing assertion is a type error.
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
function assertType<_T extends true>(): void {}

// A .ts file imported as an asset is a URL string
import clientURL from "./client.ts" with {type: "asset", assetBase: "/assets/"};
assertType<Equals<typeof clientURL, string>>();

// The same file without attributes keeps its own exports
import main, {count} from "./client.ts";
assertType<Equals<typeof main, () => void>>();
assertType<Equals<typeof count, number>>();

// assetBase alone does not select the declaration
import clientModule from "./client.ts" with {assetBase: "/assets/"};
assertType<Equals<typeof clientModule, () => void>>();

// CSS and SVG files imported as assets are URL strings
import stylesURL from "./styles.css" with {
	type: "asset",
	assetBase: "/assets/",
};
import logoURL from "./logo.svg" with {type: "asset", assetBase: "/static/"};
assertType<Equals<typeof stylesURL, string>>();
assertType<Equals<typeof logoURL, string>>();

// Extra attributes (assetBase, assetName) are accepted
import faviconURL from "./favicon.ico" with {
	type: "asset",
	assetBase: "/",
	assetName: "favicon.ico",
};
assertType<Equals<typeof faviconURL, string>>();

// Standard JSON imports are unaffected
import data from "./data.json" with {type: "json"};
assertType<Equals<typeof data, {count: number}>>();

// Glob imports return Record<string, string> at runtime, but the "*" pattern
// also matches them, so with type: "asset" they are (wrongly) typed string.
import publicURLs from "./public/**/*" with {type: "asset", assetBase: "/"};
assertType<Equals<typeof publicURLs, string>>();

export {
	clientURL,
	main,
	count,
	clientModule,
	stylesURL,
	logoURL,
	faviconURL,
	data,
	publicURLs,
};
