# Changelog

All notable changes to Shovel will be documented in this file.

## Unreleased

### Breaking Changes

- **`@b9g/assets/global.d.ts` is removed** — the file of ambient declarations that typed `*.css`, `*.svg` and other imports as URL strings is no longer published. Ambient declarations are global to a program, so they belong in the application: declare the file types you import in your own project, or with TypeScript 7.1+ use the single `with {type: "asset"}` declaration below. The file's catch-all `declare module "*"` also mistyped every attributed import under TypeScript 7.1, such as `with {type: "json"}`. See [Assets reference](docs/reference/assets.md#typescript).
- **`trailingSlash()` no longer normalizes paths starting with `//`** — a path such as `//foo/` is left alone, because the redirect would leave the origin. Otherwise it behaves as before: it only redirects when the request would be a 404, wherever it is declared. ([#121](https://github.com/bikeshaving/shovel/pull/121))
- **`@b9g/router` middleware prefixes are patterns** — the prefix in `router.use(prefix, middleware)` is now matched like a route pattern, on segment boundaries, so `:params`, `*` and `(...)` in a prefix are pattern syntax instead of literal text. `use("/files*", mw)` now runs on `/files/a`, and `use("/a(b)", mw)` runs on `/ab` instead of `/a(b)`. A prefix of `/` now applies to every path, like global middleware. ([#125](https://github.com/bikeshaving/shovel/pull/125))
- **`@b9g/router` rejects routes and prefixes written as URLs** — only the path was ever matched, so `route("https://internal.example/debug")` answered on every host. It now throws. ([#125](https://github.com/bikeshaving/shovel/pull/125))
- **A mounted `@b9g/router` router can't be changed** — `mount()` copies a subrouter's routes, middleware and redirects once, so anything added to the subrouter afterwards silently never applied. Adding to a router after it has been mounted now throws; register everything before calling `mount()`. ([#125](https://github.com/bikeshaving/shovel/pull/125))
- **`@b9g/platform/runtime` no longer exports its lifecycle symbols** — `kServiceWorker`, `kDispatchInstall` and `kDispatchActivate` are gone, and so is `ShovelServiceWorker._setState()`. A platform adapter that used them to mark a registration as active calls the new `createActivatedRegistration(scope, scriptURL)`; `runLifecycle()` still dispatches install and activate. ([#122](https://github.com/bikeshaving/shovel/pull/122))

- **`BroadcastChannel` follows the standard** — `postMessage()` with something that can't be cloned, such as a function, now throws `DataCloneError`; before, the other channels got a `messageerror` event and the sender heard nothing. A message still waiting when a channel closes is dropped, and outside Cloudflare each message arrives as a task of its own, not a microtask.

### Features

- **WebSockets** — a fetch handler accepts a connection with `event.upgradeWebSocket()`, and the connection's life arrives as `websocketopen`, `websocketmessage` and `websocketclose` events, each with the connection as `event.source`. `upgradeWebSocket({data})` attaches data to the connection; it also takes a promise, and a `Response` from it rejects the upgrade, so authentication can be async. An upgrade from a page on another origin gets a 403 unless `upgradeWebSocket({origin})` allows it. `source.subscribe(channel)` forwards everything posted on a `BroadcastChannel` to the connection. The same code runs on Node (with the `ws` package), Bun and Cloudflare, in the worker pool as well as with one worker. Cloudflare needs a `SHOVEL_WS` Durable Object binding, where idle connections hibernate, and an optional `SHOVEL_PUBSUB` binding for channels that span isolates. Node and Bun accept messages up to 16 MiB, and disconnect a client that leaves more than that unread or unhandled. See `examples/chat`. ([#85](https://github.com/bikeshaving/shovel/pull/85))
- **`@b9g/indexeddb`** — a new package: the IndexedDB API for runtimes that lack it. It passes 1,505 of the 1,519 subtests that the Web Platform Tests report for it, run with the suite's own harness; the gaps are listed in the package README. `MemoryBackend` keeps data in memory and `SQLiteBackend` (`@b9g/indexeddb/sqlite`) keeps it in SQLite files through `bun:sqlite` on Bun and `node:sqlite` on Node 22.13 and later, falling back to `better-sqlite3` on older Node. On Node, the SQLite backend does not yet keep `Blob` values. The main entry and the memory backend import no Node modules, so they also load in a browser-like realm. A backend supplies its own value codec, so other storage can be plugged in through `IDBBackend`. On Bun and Node, `self.indexedDB` is installed with the SQLite backend by default; the `indexedDB` key in `shovel.json` selects another. ([#52](https://github.com/bikeshaving/shovel/issues/52), [#53](https://github.com/bikeshaving/shovel/pull/53))
- **`@b9g/url`** — a new package: `URL` and `URLSearchParams` in plain JavaScript, with no dependencies. It passes the Web Platform Tests' current data for parsing, setters and international domains. For ordinary `http(s)` URLs it is faster than Node's own `URL`; Bun's is faster at parsing. Nothing in Shovel uses it yet.
- **`@b9g/match-pattern` accepts URL-like objects** — `test()` and `exec()` take anything with a `URL`'s string properties, such as `location`, a `URL` from another realm, or one from `@b9g/url`. Before, these were taken for an object of URL parts and usually didn't match.
- **`@b9g/broadcastchannel`** — a new package: `BroadcastChannel` for any JavaScript realm, with a pluggable transport. It comes from Parkour, and passes the Web Platform Tests that run in a worker. It can share a realm with code that isn't trusted: channels show no state, and replacing builtins does not affect them. Shovel's own `BroadcastChannel` is now built on it.
- **`type: "asset"` import attribute** — `import client from "./client.ts" with {type: "asset", assetBase: "/assets/"}` marks an asset import. With TypeScript 7.1+, one ambient declaration in your project, `declare module "*" with {type: "asset"} { const url: string; export default url; }`, types every such import as a URL string, including `.ts` entry points that TypeScript otherwise typed as the module's own exports. Imports with only `assetBase` keep working as before; `type: "asset"` without `assetBase` is a build error. `create-shovel` templates now emit `type: "asset"`. See [Assets reference](docs/reference/assets.md#typescript).
- **`router.connect(navigation, render)`** — connects a router to the browser's Navigation API, so it answers navigations on the client. A navigation that matches a route becomes a request handled as `handle()` would, so the router's middleware runs in the browser; a route with no handler is sent on to the server with `fetch`, and the response goes to `render`. A redirect that comes back with the response is shown at its target without a second request. Where the browser has precommit handlers, the URL changes once the response is in; otherwise, and for back and forward, it changes first. The router's own redirects are applied without a request, and everything else is left to the browser as an ordinary page load, reloads included. `router.resolve(url, method?)` reports the redirect or route for a URL without running handlers. There is no History API fallback; without the Navigation API every navigation is a page load. ([#86](https://github.com/bikeshaving/shovel/issues/86), [#121](https://github.com/bikeshaving/shovel/pull/121))
- **`@b9g/router` routes and redirects are serializable** — `router.toJSON()` returns the router's routes and redirects in declaration order, and `Router.fromJSON()` rebuilds a match-only router from it, for example on the client. `redirect(from, to, {status?, fallback?})` and `router.redirect()` declare redirects as data, from a pattern (`/old/:id` to `/new/:id`) or a `RegExp` (`$1`). A redirect answers before any route, like middleware that returns a response; with `fallback: true` it lets the rest of the chain run and only applies when the result is a 404. `trailingSlash()` is now a fallback redirect, so it serializes too. Captures can't change the origin a redirect's target was written for, and the router refuses a redirect that its own redirects would lead back around in a loop, logging an error instead. `mount()` now carries a subrouter's redirects over and keeps its declaration order. A route declared with `{serialize: false}`, or a subrouter mounted with it, is left out of `toJSON()`. ([#86](https://github.com/bikeshaving/shovel/issues/86), [#118](https://github.com/bikeshaving/shovel/issues/118), [#124](https://github.com/bikeshaving/shovel/issues/124), [#121](https://github.com/bikeshaving/shovel/pull/121))

- **`shovel build --platform cloudflare --save`** — writes the wrangler settings the build needs: `main`, `compatibility_date`, `compatibility_flags` and the `assets` table with its `ASSETS` binding, `html_handling = "none"` and `run_worker_first = true`, so that middleware such as authentication covers static files as it does on Node and Bun. It creates a `wrangler.toml` if there is no config, and otherwise adds only what is missing from `wrangler.json`, `wrangler.jsonc` or `wrangler.toml`, keeping comments and formatting. A value you set is never changed, and a file it can't extend safely is left alone, with a list of what to add. Without `--save`, the build warns about missing settings. `shovel develop` now also runs the worker first and serves assets with `html_handling: "none"` on Cloudflare, so an app there needs the `assets()` middleware to serve its assets, and `create-shovel` writes the complete config for new Cloudflare projects. See [Deployment](docs/guides/05-deployment.md#wrangler-config). ([#105](https://github.com/bikeshaving/shovel/pull/105))

- **`@b9g/router` limits pathname length** — `new Router({maxPathLength})`, default 2048 characters. A longer pathname gets `414 URI Too Long` before any matching, which bounds how long a backtracking-prone pattern such as `/*/*/*/end` can take to fail. ([#129](https://github.com/bikeshaving/shovel/pull/129))

### Bug Fixes

- **`@b9g/url` instances have no own keys** — a `URL` kept its state under enumerable symbols, so `new URLSearchParams(url)` threw a `TypeError` where browsers give empty params. `URL`, `URLSearchParams` and their iterators now have no own properties, as in browsers, and work when frozen. Fixed in `@b9g/url` 0.1.1.
- **Workers that die are replaced on Node and Bun** — an uncaught error ended its worker for good, requests it was handling waited out the 30-second timeout, and once every worker had died the server exited with code 0, as if it had been told to stop. Another worker now starts in its place, after a growing delay if they keep dying; the dead worker's requests fail and its WebSockets close at once. If no workers are left and five replacements in a row fail to start, the server exits with code 1. A worker that exits while starting is reported at once instead of after 30 seconds. ([#135](https://github.com/bikeshaving/shovel/pull/135))
- **`@b9g/router` sibling routes keep their own param names** — `/orgs/:org/settings` and `/orgs/:user/profile` share a node in the route tree, which kept the first route's name, so the second route got `{org: "bob"}`. Each route now names its own params. ([#125](https://github.com/bikeshaving/shovel/pull/125))

- **`@b9g/router` path-scoped middleware runs where it should** — `use("/admin/", mw)` now covers `/admin/users`, a prefix with params such as `/:tenant` (including a mount path) now runs its middleware, and non-ASCII prefixes match the encoded request path. ([#125](https://github.com/bikeshaving/shovel/pull/125))

- **`@b9g/router` middleware under a prefix can't be skipped or misled by the pattern** — a prefix that starts with an optional group, such as `{/:lang}?/admin`, never matched, so its middleware (authentication, say) silently didn't run. And middleware under a prefix with params now gets that prefix's own params: under `/users/:id`, `context.params.id` is the user even when the route is `/users/:userId/posts/:id`. ([#125](https://github.com/bikeshaving/shovel/pull/125))
- **`cors()` keeps the handler's `Vary` header** and adds `Origin` to it, instead of replacing it. ([#125](https://github.com/bikeshaving/shovel/pull/125))

- **`@b9g/router` `match()` lists every method served for a path**, so an `Allow` header built from it is complete, and a `mount()` that throws leaves both routers unchanged. ([#125](https://github.com/bikeshaving/shovel/pull/125))

- **`MatchPattern` path params win over search params** — in `/users/:id`, a request for `/users/1?id=2` now gives `params.id === "1"`, so a query string can't spoof a path param. The search value stays in `search.groups`. ([#129](https://github.com/bikeshaving/shovel/pull/129))

- **A fetch listener that throws no longer stops the server** — an error thrown by the listener itself, rather than through `respondWith()`, ended the worker, and nothing restarted it. The request now fails with that error, like any other. ([#85](https://github.com/bikeshaving/shovel/pull/85))
- **Node stops streaming to clients that have left** — a streamed response was read to its end as fast as possible, however slowly the client read and even after it disconnected, so an endless one filled the server's memory. ([#85](https://github.com/bikeshaving/shovel/pull/85))

- **Errors keep their status in the worker pool** — an `HTTPError` thrown by a fetch handler running in a worker gets the response it would get with a single worker, such as a 401, instead of always a 500. ([#85](https://github.com/bikeshaving/shovel/pull/85))

- **`@b9g/node-webworker` no longer drops early messages** — a message posted right after `new Worker(...)` could arrive while the worker script was still loading, before it had a listener, and was lost. The worker now queues messages until the script registers a `message` listener or sets `onmessage`, then delivers them in order. A worker that awaits a message at top level receives it instead of hanging.

### Dependencies

- `@b9g/node-webworker` 0.2.2

## [0.2.23] - 2026-08-12

### Bug Fixes

- **ASSETS directory enumeration hardened** — `@b9g/platform-cloudflare/directories` no longer imports the `shovel:assets` virtual module from library code, which broke consumers bundling outside a shovel build ("Could not resolve shovel:assets" under plain wrangler/esbuild/Vite); the manifest is registered at worker startup via the new `@b9g/assets/manifest` registry, routed through `@b9g/platform-cloudflare/runtime` so it resolves from the platform package's own dependency context (pnpm-isolated and Yarn PnP layouts included). Enumeration is now indexed (no full-manifest rescan per call), malformed manifests degrade to `NotSupportedError` instead of crashing, file/directory name collisions resolve deterministically to the directory, and `getFileHandle` resolves through the manifest without a network probe — halving ASSETS subrequests for list-then-read walks. ([#109](https://github.com/bikeshaving/shovel/pull/109), [#111](https://github.com/bikeshaving/shovel/pull/111))
- **Generated node/bun entries no longer bare-import transitive dependencies** — generated worker and supervisor code imported `@logtape/logtape` and `@b9g/node-webworker` directly, which resolves from the user's project root and fails under pnpm-isolated/Yarn-PnP layouts; `getLogger` is now re-exported from `@b9g/platform/runtime` and `NodeWebWorker` from `@b9g/platform-node`. ([#112](https://github.com/bikeshaving/shovel/pull/112))
- **Asset manifest injection fails closed** — the build-time placeholder replacement is scoped to the build's own emitted bundles, verifies the replaced content before an atomic write-then-rename, covers multiple placeholder occurrences, skips rewriting `dist/` entirely when the build failed, and reports failures once through esbuild's error channel. Previously a missed replacement could ship a worker that throws `ReferenceError` at module evaluation while the build reported success. ([#112](https://github.com/bikeshaving/shovel/pull/112), [#113](https://github.com/bikeshaving/shovel/pull/113), [#115](https://github.com/bikeshaving/shovel/pull/115))
- **`shovel develop` survives failed rebuilds** — `Bundler.rebuild()` now owns log-and-survive error handling, so a failed manual reload (Ctrl+R) logs instead of killing the dev server. ([#113](https://github.com/bikeshaving/shovel/pull/113))

### Dependencies

- `@b9g/platform-cloudflare` 0.1.19, `@b9g/assets` 0.2.2, `@b9g/platform` 0.1.20, `@b9g/platform-node` 0.1.18, `@b9g/platform-bun` 0.1.18

## [0.2.22] - 2026-08-11

### Features

- **Directory enumeration on Cloudflare ASSETS** — Directories backed by the ASSETS binding (`CloudflareAssetsDirectory`) now support `entries()`/`keys()`/`values()`, powered by the asset manifest the build already bundles into the worker. The standard content-walking idiom — blog indexes, feeds, sitemaps, prerender route lists derived from `content/**` — now runs unchanged on Cloudflare Workers and Pages, with no new config. Enumeration reflects the build's asset snapshot (the same lifetime as the binding itself); outside a shovel build, listing still throws `NotSupportedError` while named reads work as before. ([PR #104](https://github.com/bikeshaving/shovel/pull/104))

### Dependencies

- `@b9g/platform-cloudflare` 0.1.18

## [0.2.21] - 2026-07-14

### Security

- **Unhandled errors leaked stack traces to clients** — The debug error page renders `error.stack` into the response body, gated on `import.meta.env.MODE !== "production"`. `MODE` was never set at build time, so on platforms with no populated `import.meta.env` (Cloudflare Workers) the check saw `undefined`, concluded "not production", and served stack traces to the public on every unhandled 4xx/5xx. Node and Bun leaked the same way unless `NODE_ENV=production` happened to be set.

  The build now bakes `MODE` into the bundle, and the error-verbosity gates test `MODE === "development"` so an unset mode **fails closed**. The verbose branch is now a build-time constant and gets eliminated from production bundles entirely. Sites deployed to Cloudflare should upgrade. (fixes [#91](https://github.com/bikeshaving/shovel/issues/91), [#100](https://github.com/bikeshaving/shovel/issues/100); [PR #102](https://github.com/bikeshaving/shovel/pull/102))

  **Note:** `@b9g/router` used standalone (outside shovel's bundler) now returns the minimal production error response by default instead of the HTML debug page. Set `MODE=development` to restore verbose errors.

## [0.2.20] - 2026-07-13

### Bug Fixes

- **Client asset minification restored in production** — PR [#68](https://github.com/bikeshaving/shovel/pull/68) (issue [#67](https://github.com/bikeshaving/shovel/issues/67)) made the client asset path honor `build.minify`, but that option defaults to `false` — so it silently stopped minifying CSS/JS in production for any site that never set it (shovel.js.org's client CSS grew from 10,656 to 13,174 bytes). Client assets now minify in production by default again; an explicit `build.minify` still overrides both paths, and the server bundle stays opt-in. ([PR #93](https://github.com/bikeshaving/shovel/pull/93))

## [0.2.19] - 2026-03-17

### Bug Fixes

- **Glob asset import clobbers individual import** — When the same file was imported both individually and via a glob pattern with different `assetBase` values, the glob import overwrote the individual import's manifest entry. Both URLs now coexist correctly. (fixes [#81](https://github.com/bikeshaving/shovel/issues/81))

## [0.2.18] - 2026-03-16

### Features

- **Glob asset imports** — Import multiple static files with a single glob pattern:
  `import urls from "./public/**/*" with { assetBase: "/", assetName: "[name].[ext]" }`
  Files flow through the existing asset pipeline (hashing, manifesting, dist/public/).
  Works across all platforms (Node, Bun, Cloudflare). ([#75](https://github.com/bikeshaving/shovel/issues/75), [PR #77](https://github.com/bikeshaving/shovel/pull/77))

### Dependencies

- Added `glob` package for glob pattern expansion in asset imports

## @b9g/platform-bun 0.1.17 - 2026-03-16

### Features

- **BroadcastChannel relay** — Worker code generation now includes BroadcastChannel message relay between supervisor and workers

## @b9g/broadcastchannel-redis 0.1.0 - 2026-03-16

### Features

- **Initial release** — Redis pub/sub backend for Shovel BroadcastChannel, enabling cross-process message broadcasting via Redis

## @b9g/platform-cloudflare 0.1.17 - 2026-03-03

### Bug Fixes

- **`@b9g/platform-cloudflare`** - Fix Miniflare dev server returning 404 for all routes by adding `routerConfig: {has_user_worker: true}` to assets config (#72)

## @b9g/platform-cloudflare 0.1.16, create-shovel 0.1.3 - 2026-03-02

### Features

- **`@b9g/platform-cloudflare`** - Miniflare dev server now configures static assets directory and `ASSETS` binding, matching Cloudflare Workers production behavior (#71)
- **`create-shovel`** - Cloudflare projects now generate a `wrangler.toml` with assets directory config (#71)

## [0.2.17] - 2026-02-26

### Bug Fixes

- **`@b9g/shovel`** - Config expressions (e.g. `"$MODE == production"`) now work in boolean build fields (`build.minify`, `build.treeShaking`, `build.sourcemap`). Schema validation was running before expression evaluation; now expressions are evaluated first (closes #69)

## [0.2.16] - 2026-02-26

### Bug Fixes

- **`@b9g/shovel`** - `build.minify` config in `shovel.json` now propagates to client asset builds. Previously client JS/CSS was always minified regardless of the setting (closes #67)

## @b9g/router 0.2.5 - 2026-02-25

### Bug Fixes

- **`@b9g/router`** - Trailing slash middleware now also redirects when a catch-all route or error-handling middleware returns a 404 Response (not just thrown `NotFound` errors). In 0.2.4 the middleware only caught thrown errors, so catch-all routes returning 404 responses would not trigger the redirect

## @b9g/router 0.2.4 - 2026-02-25

### Bug Fixes

- **`@b9g/router`** - Trailing slash middleware now only redirects as a last resort. Previously it eagerly redirected before route matching, so routes explicitly defined with (or without) a trailing slash would always be redirected. Now the middleware yields to route matching first and only redirects on 404
- **`@b9g/router`** - Added `"append"` as an alias for `"add"` in `trailingSlash()` mode

## [0.2.15] - 2026-02-25

### Bug Fixes

- **`create-shovel`** - Fixed linting in generated JS projects (missing browser globals)
- **`create-shovel`** - Fixed linting in generated Crank projects (now uses `eslint-plugin-crank`)
- **`create-shovel`** - Fixed Crank `Counter` to use `this.refresh()` callback pattern

## [0.2.14] - 2026-02-24

### Features

- **`create-shovel`** - All static-site and full-stack templates now use bundled client entry points through Shovel's asset pipeline instead of CDN links or inline scripts
- **`create-shovel`** - Added type declarations (`env.d.ts`) for htmx and Alpine in TypeScript projects
- **`create-shovel`** - Generated projects include ESLint configuration

### Bug Fixes

- **`@b9g/platform`** - Added `Window.addEventListener` overload for ServiceWorker event types in `globals.d.ts`

## [0.2.13] - 2026-02-24

### Bug Fixes

- **`@b9g/shovel`** - Fixed missing `esbuild-plugins-node-modules-polyfill` dependency causing "Cannot find package" errors at runtime

## [0.2.12] - 2026-02-24

### Bug Fixes

- **`@b9g/shovel`** - Plain `.js` and `.mjs` client assets are now bundled for the browser instead of copied raw. Previously only `.ts`/`.tsx`/`.jsx` were transpiled, so non-TypeScript Crank projects using `@b9g/crank/standalone` in client code failed with "Module name does not resolve to a valid URL" in the browser
- **`@b9g/shovel`** - Removed `.cts` from asset transpilation list (no CJS in client assets)
- **`@b9g/shovel`** - Replaced deprecated `@esbuild-plugins/node-modules-polyfill` and `@esbuild-plugins/node-globals-polyfill` with `esbuild-plugins-node-modules-polyfill`, eliminating deprecation warnings and audit vulnerabilities
- **`@b9g/router`** - Simplified logger middleware to a single response line (`200 GET / (3ms)`) instead of logging both request and response with arrow prefixes

### Improvements

- **`create-shovel`** - Added CSS owl selector (`main > * + *`) for consistent vertical spacing, removed inline margin styles
- **`create-shovel`** - Added interactive counter demo to static-site vanilla template
- **`create-shovel`** - Added API call demo to full-stack vanilla template
- **`create-shovel`** - Crank templates now include client-side hydration with `@b9g/assets`
- **`create-shovel`** - Initial project version is now `0.1.0` instead of `0.0.1`
- **`create-shovel`** - Bumped generated eslint to `^10.0.0` (fixes audit vulnerabilities in generated projects)

### Dependencies

- **`@b9g/crank`** `^0.7.2` → `^0.7.7` (type declarations)

## [0.2.11] - 2026-02-21

### Bug Fixes

- **Broken bin exports in published package** - Upgraded to `@b9g/libuild@0.1.24` which fixes `./dist/bin/` → `./bin/` rewriting in the exports map. `import "@b9g/shovel/bin/create.js"` now resolves correctly when installed from npm

### Dependencies

- **`@b9g/libuild`** `^0.1.22` → `^0.1.24`
- **`create-shovel`** `0.1.1` - README and metadata updates

## [0.2.10] - 2026-02-21

### Features

- **Crank JSX / tagged template choice** - `create-shovel` now prompts "Use JSX?" when Crank is selected. Choose JSX (`.tsx`) or tagged template literals (`.ts`, no build step)
- **Multi-file Crank templates** - Crank projects generate `server.{ext}` + `components.{ext}` with `@b9g/router` for route-based request handling
- **`--framework` and `--jsx` CLI flags** - `create-shovel --framework crank --no-jsx` skips prompts for CI/scripting
- **ESLint config for Crank projects** - Generates `eslint.config.js` with flat config format
- **Bun-aware next steps** - Post-scaffold instructions show `bun install` / `bun run develop` when bun platform is selected
- **Removed redundant `env.d.ts`** - `@b9g/platform` already ships `globals.d.ts`; scaffolded projects now use `"types": ["@b9g/platform/globals"]` in tsconfig instead

## [0.2.9] - 2026-02-20

### Features

- **Dev server Ctrl+O** - Open the dev server URL in the default browser with `Ctrl+O`
- **Dev server signal handling** - `Ctrl+Z` (suspend), `Ctrl+D` (quit), `Ctrl+\` (quit) now work correctly in raw mode instead of being silently swallowed
- **Dev server input passthrough** - Typing, Enter, and Backspace now echo to stdout instead of being dropped

### Dependencies

- **`@logtape/logtape`** `^1.2.0` → `^2.0.0` across all packages
- **`@logtape/file`** `^1.0.0` → `^2.0.0`
- **`@b9g/filesystem`** `0.2.0` - Version bump
- **`@b9g/filesystem-s3`** `0.2.0` - Version bump

### Documentation

- **`@b9g/filesystem` README rewritten** - All class names were fabricated in the previous README. Corrected to match actual exports: `MemoryDirectory`, `NodeFSDirectory`, `S3Directory`, `CustomDirectoryStorage`
- Fixed inaccurate config options in `@b9g/assets` README
- Fixed `PostMessageCache` constructor signature in `@b9g/cache` README
- Fixed import paths in `@b9g/oauth2` README (`@b9g/auth` → `@b9g/oauth2`)

## [0.2.8] - 2026-02-10

### Bug Fixes

- **Config file watching during develop** - `shovel.json` and `package.json` changes are now correctly detected during `shovel develop`. The previous `fs.watch()` approach broke on atomic saves (most editors write to a temp file then rename). Now uses esbuild's native `watchFiles` mechanism which handles this correctly. ([#59](https://github.com/bikeshaving/shovel/issues/59))

### Features

- **Dev server keyboard shortcuts** - `Ctrl+R` (reload), `Ctrl+L` (clear), `Ctrl+C` (quit), `?` (help) shortcuts in the dev server terminal. Only active when stdin is a TTY. ([#60](https://github.com/bikeshaving/shovel/issues/60))

## [0.2.7] - 2026-02-06

### Features

- **Request logger middleware** - New `logger()` middleware in `@b9g/router/middleware` logs requests and responses with timing via LogTape (default category: `["app", "router"]`)
- **CLI flags for create-shovel** - `--template`, `--typescript`/`--no-typescript`, `--platform` flags to bypass interactive prompts. `--template crank` is shorthand for static-site + Crank.js.
- **Logger in generated templates** - All Router-based templates (api, full-stack) now include `router.use(logger())` out of the box

### Dependencies

- **`@b9g/router`** `0.2.2` - Added `@logtape/logtape` as explicit dependency (was previously resolved via workspace only)

## [0.2.6] - 2026-02-06

### Features

- **UI framework selection in create-shovel** - Choose between Vanilla, HTMX, Alpine.js, and Crank.js when scaffolding static-site and full-stack templates ([#44](https://github.com/bikeshaving/shovel/pull/44))
- **Default `["app"]` logger category** - User application logs under `["app", ...]` now work out of the box without configuration. Framework logs under `["shovel", ...]`, third-party libraries remain silent unless opted in.
- **Default exports for cache and filesystem modules** - `@b9g/cache/memory`, `@b9g/cache-redis`, `@b9g/filesystem/node-fs`, `@b9g/filesystem/memory`, and `@b9g/filesystem/bun-s3` now have default exports, so `"export"` can be omitted from `shovel.json` config.

### Bug Fixes

- **Cache API compliance** - Wildcard pattern matching (`"*"`) for cache and directory configs, `PostMessageCache` now accepts `RequestInfo | URL` per spec, `matchPattern()` restored for config lookups ([#43](https://github.com/bikeshaving/shovel/pull/43))
- **Direct cache in single-worker dev mode** - Dev workers now use `MemoryCache` directly instead of `PostMessageCache` when `workers: 1`, avoiding unnecessary serialization overhead
- **Node.js Request body duplex** - Added `duplex: "half"` to Node.js Request construction to fix body streaming
- **Website 404 errors** - Views now throw `NotFound` from `@b9g/http-errors` instead of raw errors, returning proper 404 responses
- **Fixed `@b9g/cache-redis` module path in docs** - Documentation referenced `@b9g/cache/redis` instead of the correct `@b9g/cache-redis`

### Tests

- **PostMessageCache WPT tests** - 29 Web Platform Tests now run against PostMessageCache to verify serialization round-trip compliance
- **Pattern matching unit tests** - Wildcard, prefix, and exact-match priority tests for cache and directory factories
- **End-to-end cache tests** - Runtime tests for KV server, multi-cache independence, and wildcard priority

## [0.2.3] - 2026-02-02

### Features

- **Enable code splitting for client-side bundles** - Dynamic imports in client scripts now create separate chunks instead of being inlined, allowing heavy dependencies to be lazy-loaded. ([#39](https://github.com/bikeshaving/shovel/pull/39), fixes [#38](https://github.com/bikeshaving/shovel/issues/38))

### Bug Fixes

- **Use unique manifest keys for chunks** - Chunk files are now keyed by URL to avoid collisions when the same chunk appears in different assetBase directories.

## [0.2.2] - 2026-01-30

### Bug Fixes

- **Fix asset manifest invalidation in dev mode** - Assets with new content hashes after client bundle changes no longer return 404. The root cause was build-time manifest resolution reading stale data from disk during rebuilds. ([#36](https://github.com/bikeshaving/shovel/pull/36), fixes [#35](https://github.com/bikeshaving/shovel/issues/35))

## [0.2.1] - 2026-01-28

### Improvements

- **Improved create-shovel UX** - Better templates and user experience for project scaffolding

## [0.2.0] - 2026-01-28

This is a major release that establishes Shovel as a complete ServiceWorker-based meta-framework with locked-down APIs for core packages, a unified configuration system, and comprehensive platform support.

### Highlights

- **Consistent Worker Execution Model** - ServiceWorker code always runs in a worker thread
- **ESBuild Configuration Support** - Custom esbuild options in shovel.json
- **Config Expression Syntax** - `$PORT || 3000`, `$DATABASE_URL ?? null`
- **Comprehensive Logging System** - Built-in LogTape integration
- **Database Storage API** - IndexedDB-style migrations with `self.databases`
- **CORS Middleware** - New middleware in `@b9g/router/middleware`
- **Unified Build System** - New `ServerBundler` class, platform-driven entry points

### Breaking Changes

- `self.buckets` renamed to `self.directories`
- `shovel activate` command removed - Use `shovel build --lifecycle` instead
- `loadServiceWorker()` removed - Use `platform.serviceWorker.register()` instead
- `@b9g/router` trailingSlash middleware moved to `@b9g/router/middleware`
- `self.loggers.get()` now takes an array: `self.loggers.get(["app", "db"])`

### CLI

- `shovel develop` - Development server with hot reload
- `shovel build` - Production build with `--lifecycle` flag for lifecycle events
