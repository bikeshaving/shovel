# @b9g/platform-web

Browser platform adapter for Shovel. Builds a ServiceWorker application into a script that runs as a real browser Service Worker, so an app written for a server can be hosted as static files and works offline.

## Installation

```bash
npm install @b9g/platform-web
```

## Usage

```bash
shovel develop src/app.js --platform web
shovel build src/app.js --platform web
```

`shovel develop` serves a page that registers the worker. The app takes over from there, and pages reload after each rebuild.

`--lifecycle` is not supported: the browser runs `install` and `activate`.

## Deploying

`shovel build` writes:

```
dist/
├── server/
│   └── worker.js   # The Service Worker, a classic script
└── public/         # Static assets
```

Any static host will do. It has to serve, over HTTPS:

1. The contents of `dist/public` at the root of the site.
2. `dist/server/worker.js` at the root of the site too, for example as `/sw.js`. A worker only controls pages below its own path. Do not let the host cache it for long.
3. A page that registers the worker. Shovel does not generate one:

```html
<!doctype html>
<script>
	navigator.serviceWorker.addEventListener("controllerchange", () => {
		location.reload();
	});
	navigator.serviceWorker.register("/sw.js");
</script>
```

A visitor's first request always goes to the host, because there is no worker yet. Serve this page for every path that the app handles, so that links into the app work.

Do not deploy the rest of `dist/server`. The worker itself is public, so it must not contain secrets.

## How It Works

- **Startup**: the app's module is evaluated synchronously with the worker's script, after Shovel has set up its globals. Handlers for `push`, `message`, `notificationclick` and other events are the browser's own.
- **Install**: every asset of the build is stored in a cache, then the app's `install` handlers run. If either fails, the previous build stays in charge.
- **Updates**: a new build calls `skipWaiting()` and `clients.claim()`, so it takes over open pages at once. The previous build's assets are then deleted.
- **Fetch**: same-origin requests go to the app. If it does not call `respondWith()`, the browser goes to the network. Requests to other origins never reach the app. An uncaught error becomes a 500 response, or the status of an `HTTPError`.
- **Self-fetch**: `fetch("/path")` in the app is answered by the app, or by the network if the app does not handle it.

| Global | In the browser |
|--------|----------------|
| `self.caches` | The browser's Cache API. Shovel's own asset caches are hidden. |
| `self.directories` | `public`: the build's static assets, read-only. Others need a module in `shovel.json`. |
| `self.cookieStore`, `event.cookieStore` | The browser's cookies. See below. |
| `self.loggers` | LogTape, to the worker's console by default |
| `self.clients`, `self.registration`, `self.skipWaiting()`, `self.indexedDB`, `BroadcastChannel` | The browser's own |

## Limits

### No top-level await

Browsers reject it in Service Workers, so the build fails if the app or anything it imports uses it. Do the work in an `install` or `activate` handler, or start it in a function and await its promise where it is used.

### Request context is lost after an await

Browsers have no `AsyncLocalStorage`, and `await` cannot be hooked from JavaScript. Unless the browser has a native `AsyncContext`, which Shovel then uses, a value set with `AsyncContext.Variable.run()` is only visible until the first `await`. After that `get()` returns the default value. It never returns the value of another request.

`self.cookieStore` depends on this. While a request is being handled it throws an `InvalidStateError` once the context is lost, so use `event.cookieStore`, which always works. A router with middleware awaits before it calls a route's handler. To reach the cookies there, keep them by request:

```javascript
const cookies = new WeakMap();

router.route("/account").get(async (request) => {
	const session = await cookies.get(request).get("session");
	// ...
});

self.addEventListener("fetch", (event) => {
	cookies.set(event.request, event.cookieStore);
	event.respondWith(router.handle(event.request));
});
```

`AsyncContext.Snapshot` can also carry context over an `await` by hand.

For the same reason, the limit on an app that fetches itself in a loop only works for requests made before an `await`.

### Cookies

A browser hides the `Cookie` header from a worker and drops `Set-Cookie` from its responses. `event.cookieStore` uses the browser's [CookieStore](https://developer.mozilla.org/en-US/docs/Web/API/CookieStore) instead. Changes are written when the response is ready. That means:

- `request.headers.get("cookie")` is always `null`, and a `Set-Cookie` header you set yourself is lost.
- `HttpOnly` cookies are invisible, and setting one is an error.
- In a browser without CookieStore, using `event.cookieStore` is an error.

### No environment variables

`process.env` and `import.meta.env` are empty objects, apart from `import.meta.env.MODE`. Values from the build's environment are not copied, because the bundle is public. To add one, use `build.define` in `shovel.json`.

### Not supported

- `self.databases`, and the `databases`, `indexedDB` and `broadcastChannel` settings in `shovel.json`
- Modules that need Node.js

### Development

- Service Workers need HTTPS or `localhost`. The dev server is reachable on the network, but another device will not run the worker over plain HTTP.
- The dev server refuses requests whose `Host` is not `localhost`, an IP address, or the `--host` value, which protects it from DNS rebinding. A tunnel has to rewrite the header.
- A worker stays registered for its origin after the dev server stops. If another project on the same port shows the wrong app, unregister it in the browser's developer tools.

## Configuration

The defaults, which `shovel.json` can override:

```json
{
	"platform": "web",
	"caches": {
		"*": {
			"module": "@b9g/platform-web/caches",
			"export": "WebNativeCache"
		}
	},
	"directories": {
		"public": {
			"module": "@b9g/platform-web/directories",
			"export": "WebCacheDirectory"
		}
	}
}
```

## Exports

### Main Package (`@b9g/platform-web`)

- `WebPlatform` - Platform adapter (default export)

### Caches (`@b9g/platform-web/caches`)

- `WebNativeCache` - Cache in the browser's Cache API (default export)
- `WebCacheStorage` - `self.caches` in a browser Service Worker

### Directories (`@b9g/platform-web/directories`)

- `WebCacheDirectory` - Read-only directory of the build's static assets (default export)
- `WebCacheDirectoryHandle`, `WebCacheFileHandle` - The handles it is made of

### Runtime (`@b9g/platform-web/runtime`)

- `startServiceWorker(options)` - Start an app. The generated entry calls it.
- `WebFetchEvent` - The fetch event that the app gets

### AsyncContext (`@b9g/platform-web/async-context-stub`)

- `AsyncContext` - Replaces `@b9g/async-context` in web builds

## Browser Support

Tested in Chromium in CI, and in WebKit on macOS. It has not been tested in Firefox.

## License

MIT
