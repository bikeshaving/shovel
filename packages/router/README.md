# @b9g/router

**Universal request router built on web standards with generator-based middleware.**

## Features

- **Web Standards**: Built on URLPattern-like syntax, Request, and Response APIs
- **Generator Middleware**: Uses `yield` for flow control (no Express-style `next()`)
- **Universal**: Same code runs in browsers, Node.js, Bun, and edge platforms
- **Simple Context**: Route parameters and middleware-extensible context
- **Router Composition**: Mount subrouters with path prefixes

## Installation

```bash
npm install @b9g/router
```

## Quick Start

```javascript
import {Router} from '@b9g/router';

const router = new Router();

// Simple route
router.route('/hello').get(() => new Response('Hello World!'));

// Route with parameters
router.route('/posts/:id').get((request, context) => {
  const {id} = context.params;
  return Response.json({id, title: `Post ${id}`});
});

// Handle request
const response = await router.handle(request);
```

## Middleware

The router supports function and generator-based middleware with `yield` for clean flow control:
```javascript
// Function middleware
router.use(async (request, context) => {
  if (!request.headers.get('Authorization')) {
    return new Response('Unauthorized', { status: 401 });
  }
  // Return null/undefined to continue to next middleware
  return null;
});

// Generator middleware
router.use(async function* (request, context) {
  console.log(`${request.method} ${request.url}`);
  const response = yield request;
  console.log(`${response.status}`);
  return response;
});
```

## API Reference

### Router

#### Constructor

```javascript
new Router()
new Router({maxPathLength: 4096})
```

`maxPathLength` is the longest pathname the router will match, in characters, and defaults to 2048. A longer request gets `414 URI Too Long` before any route or middleware runs, and `match()` returns `null`. The query string doesn't count. It must be a positive number; `Infinity` disables the limit.

The limit caps how long matching can take, but it doesn't make every pattern safe. A pattern with three or more params or wildcards that can split a URL several ways, such as `/:a-:b-:c` or `/*/*/*/end`, makes the regular expression engine try each split before it fails, and the time grows quickly with the path's length: at the default limit a crafted path can still take seconds to reject. Keep patterns to at most two such pieces, or lower `maxPathLength` if you need more.

#### Methods

##### `route(pattern)`

Create a route builder for the given pattern.

```javascript
router.route('/api/posts/:id')
  .get(handler)
  .post(handler)
  .delete(handler);
```


##### `use(middleware)`

Add global middleware.

```javascript
router.use(loggingMiddleware);
```

##### `use(pathPrefix, middleware)`

Add middleware that only runs for paths under `pathPrefix`. Prefixes match on segment boundaries, so `/admin` covers `/admin` and `/admin/users` but not `/administrator`. A trailing slash is ignored (`/admin/` is the same as `/admin`), and `/` is the same as global middleware. Prefixes use the same pattern syntax as routes:

```javascript
router.use('/admin', authMiddleware);
router.use('/users/:id', loadUserMiddleware); // /users/42, /users/42/posts
```

In middleware with a prefix, the prefix's own params win over the matched route's: `loadUserMiddleware` reads the user from `context.params.id` even when the route is `/users/:userId/posts/:id`. The route's other params are there too.

`/admin/*` covers what is under `/admin` but not `/admin` itself, so protect a section with `/admin`. A prefix is tested against every request, so the advice about `maxPathLength` above matters more here than in a route: with a prefix like `/:a-:b-:c/edit`, a crafted path takes seconds to answer even if no route matches it.

##### `handle(request): Promise<Response>`

Handle an incoming request and return a response.

```javascript
const response = await router.handle(request);
```

##### `mount(path, subrouter, options?)`

Mount a subrouter at a specific path prefix.

```javascript
const apiRouter = new Router();
apiRouter.route('/users').get(handler);

const mainRouter = new Router();
mainRouter.mount('/api/v1', apiRouter);
// Routes become: /api/v1/users
```

The mount path may use pattern syntax, such as `/:tenant`; the subrouter's middleware then runs for every path the mount path matches. `mount()` copies the subrouter's routes, middleware and redirects, so a mounted router throws if you add more to it afterwards. Register everything before mounting.

##### `match(url): RouteMatch | null`

Match a URL against registered routes without executing handlers.

```javascript
const match = router.match(new URL('https://example.com/api/users'));
if (match) {
  console.log(match.params, match.methods);
}
```

#### Properties

##### `routes: RouteEntry[]`

Read-only array of registered routes for introspection.

```javascript
router.routes.forEach(route => {
  console.log(route.pattern, route.method);
});
```

##### `middlewares: MiddlewareEntry[]`

Read-only array of registered middleware for introspection.

```javascript
router.middlewares.forEach(mw => {
  console.log(mw.pathPrefix);
});
```

### `redirect(from, to, options?)`

Create a redirect. `from` is a pattern like `/old/:id`, with `:id` reusable in `to`, or a `RegExp` with `$1` and so on in `to`. The default status is 301.

```javascript
import {redirect} from '@b9g/router';

router.use(redirect('/old/:id', '/new/:id'));
// The same thing
router.redirect('/old/:id', '/new/:id');
```

A redirect is also a function: call it with a request and it returns the redirect `Response`, or `null` when the request does not match. A registered redirect behaves like this function middleware:

```javascript
const toNew = redirect('/old/:id', '/new/:id');

router.use((request) => {
  // A response ends the chain here; null carries on to the next middleware
  return toNew(request);
});
```

So it answers before any route, wherever the routes are declared. Middleware declared before it wraps the redirect response, and middleware declared after it does not run when it redirects.

```javascript
router.use(cors());                 // adds CORS headers to the redirect
router.redirect('/old', '/new');
router.use(auth);                   // skipped when /old redirects
```

Pass `{fallback: true}` for a redirect that only applies when the request would otherwise be a 404. `trailingSlash()` is a fallback redirect. It behaves like this generator middleware, which yields first so that the rest of the chain runs, middleware and route alike, and redirects if the result is a 404, thrown or returned:

```javascript
import {isHTTPError} from '@b9g/http-errors';

router.use(async function* (request) {
  try {
    const response = yield request;
    if (response.status !== 404) return response;
    // A returned 404: redirect if the request matches
    return toNew(request) ?? response;
  } catch (error) {
    // A thrown 404: the same, or else pass the error on
    const redirected =
      isHTTPError(error) && error.status === 404 && toNew(request);
    if (!redirected) throw error;
    return redirected;
  }
});
```

The middleware written out by hand differs from the registered redirect in two ways: it is not included in `router.toJSON()`, and it is not covered by the loop check below.

```javascript
// /docs/intro is served by its route; every other /docs/* page redirects
router.redirect('/docs/:page', '/guides/:page', {fallback: true});
router.route('/docs/intro').get(handler);
```

The router does not send a request around a loop of its own redirects. Before it redirects, it follows its redirects from the target, and if they lead back to a URL already visited, as with `/a` to `/b` and `/b` to `/a`, it logs an error and carries on as if the redirect were not there, which usually means a 404. It only sees redirects declared this way: one returned by a handler, by other middleware or by another server is not followed.

### Serialization

`router.toJSON()` returns the router's routes and redirects as plain data, and `Router.fromJSON()` rebuilds a router from it, for example in the browser. Handlers and other middleware are never serialized.

```javascript
// Server
const data = JSON.stringify(router);

// Client
const client = Router.fromJSON(data);
client.match('/posts/42');            // {params: {id: '42'}, methods: ['GET']}
await client.handle(request);         // the same redirect the server would send, or a 404
```

The rebuilt router is match-only: it knows which route matches a URL but has no handlers to run. A fallback redirect therefore fires on it only when no route matches, because it cannot tell whether a matching route's handler would answer 404.

The serialized data lists every route's pattern and name. To keep a route out of it, pass `serialize: false` to the route, or to `mount()` to leave out all of a subrouter's routes and redirects:

```javascript
router.route('/debug/:id', {serialize: false}).get(handler);
router.mount('/admin', adminRouter, {serialize: false});
```

These still work on the server. A client router does not know they exist, so it should send any URL it cannot match to the server. This does not replace access control.

##### `resolve(url, method?): Resolution | null`

`router.resolve()` says what the routes and redirects make of a URL, without running any handler or middleware. It returns `{redirect: {location, status}}`, `{route}` with the same value as `match()`, or `null` when the router has nothing for the URL. `method` defaults to `GET`. On a router from `fromJSON()` it agrees with `handle()`.

```javascript
client.resolve('https://example.com/old/42');   // {redirect: {location: 'https://example.com/new/42', status: 301}}
client.resolve('https://example.com/posts/42'); // {route: {params: {id: '42'}, methods: ['GET'], pattern: '/posts/:id'}}
client.resolve('https://example.com/nope');     // null
```

### Client-side navigation

`router.connect()` connects a router to the browser's [Navigation API](https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API). A navigation becomes a request that the router answers, in the browser, with the same middleware model as on the server.

```javascript
import {Router} from '@b9g/router';

const router = Router.fromJSON(routes); // the server's JSON.stringify(router)

// Middleware runs in the browser, around each navigation's request
router.use((request) => {
  request.headers.set('X-Requested-With', 'router');
});

const disconnect = router.connect(window.navigation, async (response, {url, route, load}) => {
  if (!response.ok) {
    // Nothing to render: load the server's own page for this URL
    return load();
  }
  render(route.name, route.params, await response.text());
});
```

##### `connect(navigation, render): () => void`

For each navigation, the router decides what to do:

- **A route matches:** the router makes a `Request` for the URL, with the form data of a form submission as a POST, and handles it as `handle()` would. Its middleware runs. A route with no handler of its own, as every route from `fromJSON()` is, is sent on to the server with `fetch`. `render` is then called with the response.
- **A redirect applies:** the navigation starts over at the redirect's target, without a request and without leaving a history entry for the URL that redirected.
- **Anything else is left to the browser,** which loads the page from the server as usual: other origins, downloads, hash changes, reloads, and any URL the router has no route or redirect for, including routes declared with `serialize: false`.

A redirect can also come back with the response: one the server sends, which `fetch` follows, or a redirect response returned by the router's own middleware or handlers. `render` then gets the final `url`, the route that matches it, and the response already fetched for it, so the target is not requested twice. If the redirect leads somewhere the router has no route for, the browser loads it.

When the URL changes depends on the browser:

- **With [precommit handlers](https://developer.mozilla.org/en-US/docs/Web/API/NavigateEvent/intercept),** the URL changes once the response is in, so a redirect never shows the URL it came from.
- **Without them, and for back and forward in every browser,** the URL changes first, then the request is made. A redirect replaces the history entry, so the URL it came from shows only until the response arrives.

In both cases:

- **`render` always gets a response.** Errors become error responses, as in `handle()`, a failed `fetch` included. Call `load()` to load the URL from the server as a whole document instead, for an error or a response that is not HTML. It is a GET, even where the navigation was a form POST.
- **A superseded navigation is dropped.** If another navigation starts before the response is in, `render` is not called for the first.

The second argument to `render` has `url`, `route` (`name`, `params`, `pattern`), the `request` that was answered, a `signal` that aborts if the navigation is superseded, the navigate `event`, and `load()`.

`connect()` returns a function that disconnects. It does not call `render` for the page's first load, which the server has already rendered.

To answer a route in the browser without the server, give it a handler on the client router. To change how requests reach the server, add middleware: one that returns a response answers in place of `fetch`.

**Browser support.** There is no History API fallback. `window.navigation` is `undefined` in a browser without the Navigation API; `connect()` then does nothing and every navigation is an ordinary page load. To get client-side navigation there, pass a polyfill's object instead.

### Context Object

Handler and middleware functions receive a context object:

```javascript
{
  params: Record<string, string>,    // URL parameters
  // Middleware can add arbitrary properties
}
```

Middleware can extend context with custom properties:

```javascript
router.use(async (request, context) => {
  context.user = await authenticate(request);
});
```

## Examples

### Basic API Router

```javascript
const router = new Router();

router.route('/api/health').get(() =>
  Response.json({status: 'ok'})
);

router.route('/api/posts')
  .get(async () => {
    const posts = await db.posts.findAll();
    return Response.json(posts);
  })
  .post(async (request) => {
    const data = await request.json();
    const post = await db.posts.create(data);
    return Response.json(post, {status: 201});
  });
```

### Authentication Middleware

```javascript
const router = new Router();

// Add user to context
router.use(async (request, context) => {
  const token = request.headers.get('Authorization')?.replace('Bearer ', '');
  if (token) {
    context.user = await verifyToken(token);
  }
});

// Protected route
router.route('/api/profile').get(async (request, context) => {
  if (!context.user) {
    return new Response('Unauthorized', { status: 401 });
  }
  return Response.json(context.user);
});
```

### Subrouter Mounting

```javascript
// API subrouter
const apiRouter = new Router();
apiRouter.route('/users').get(getUsersHandler);
apiRouter.route('/posts').get(getPostsHandler);

// Main router
const mainRouter = new Router();
mainRouter.mount('/api/v1', apiRouter);
// Routes become: /api/v1/users, /api/v1/posts
```

## Exports

### Classes

- `Router` - Main router class
- `RouteBuilder` - Fluent API for defining routes (returned by `router.route()`)

### Types

```typescript
// Handler and middleware types
type Handler = (request: Request, context: RouteContext) => Response | Promise<Response>
type FunctionMiddleware = (request: Request, context: RouteContext) => Response | null | undefined | Promise<Response | null | undefined>
type GeneratorMiddleware = (request: Request, context: RouteContext) => Generator<Request, Response | null | undefined, Response> | AsyncGenerator<Request, Response | null | undefined, Response>
type Middleware = GeneratorMiddleware | FunctionMiddleware

// Context and route types
interface RouteContext {
  params: Record<string, string>
}

interface RouteOptions {
  name?: string
}

interface RouterOptions {
  maxPathLength?: number
}

interface RouteMatch {
  params: Record<string, string>
  methods: string[]
}

interface RouteEntry {
  pattern: MatchPattern
  method: string
  handler: Handler
  name?: string
  middleware: Middleware[]
}

interface MiddlewareEntry {
  middleware: Middleware
  pathPrefix?: string
}

// HTTP methods
type HTTPMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS"

// Utility types
type TrailingSlashMode = "strip" | "add"
```

## Middleware Utilities

Standard middleware is available from `@b9g/router/middleware`:

```typescript
import {cors, logger, trailingSlash} from '@b9g/router/middleware';

// Request logging
router.use(logger());

// CORS middleware
router.use(cors({
  origin: "https://example.com",
  credentials: true
}));

// Trailing slash normalization
router.use(trailingSlash("strip")); // /path/ → /path
```

### Available Middleware

#### `logger(options?: LoggerOptions)`

Logs incoming requests and outgoing responses with timing information via [LogTape](https://github.com/dahlia/logtape).

```
→ GET /
← 200 GET / (3ms)
```

```typescript
interface LoggerOptions {
  category?: string[];  // Default: ["app", "router"]
}
```

#### `cors(options?: CORSOptions)`

Handles Cross-Origin Resource Sharing headers and preflight requests.

```typescript
interface CORSOptions {
  origin?: string | string[] | ((origin: string) => boolean);  // Default: "*"
  methods?: string[];  // Default: ["GET", "HEAD", "PUT", "POST", "DELETE", "PATCH"]
  allowedHeaders?: string[];  // Default: ["Content-Type", "Authorization"]
  exposedHeaders?: string[];
  credentials?: boolean;  // Default: false
  maxAge?: number;  // Default: 86400 (24 hours)
}
```

#### `trailingSlash(mode: TrailingSlashMode)`

Normalizes URL trailing slashes via 301 redirect. It is a fallback redirect: it only redirects when the request as written would be a 404, wherever you declare it.

```typescript
type TrailingSlashMode = "strip" | "add";
```

## License

MIT
