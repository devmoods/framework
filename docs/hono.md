# Hono instead of Express?

Question: can `@devmoods/express-extras` run on [Hono](https://hono.dev)
instead of Express, with no API change for the apps that use it?

Short answer: **no, not in a way that is worth it.** The public API _is_
Express. To keep it, we must keep Express' `req`, `res`, `next`, routing and
`Application`. Hono would only replace the router, and the router has to act
like Express' router anyway. We would get more code, two models, and no gain.

Tested with Hono 4.13.23, `@hono/node-server` 2.1.11, Express 5.3 and
Node 26.13 (December 2026).

## What apps use today

The API is Express all the way through:

- `impress()` returns an Express `Application` (`EnhancedApplication extends
  Application`). Apps call `app.use()`, `app.get()`, `app.set()` and so on.
- `route()`, `createRouter()`, `before()`, `auth`, `csrf`, `rateLimit()`,
  `withTransaction()`, `errorHandler()` and the SSE helpers take or return
  `(req, res, next)` handlers, typed with Express' `Request` and `Response`.
- Apps mix in other Express middleware: `express.static`
  (`staticMiddleware`), `cookie-parser`, `helmet`, Vite's `connect`
  middleware, `express.raw()` for the Stripe webhook, and plain
  `express.Router()`s.
- `postgres-admin` and `sync-engine` return Express routers.
- `@devmoods/sentry` uses `Sentry.expressIntegration()`, which hooks into
  Express' router to name spans and catch errors.
- Handlers use these the most: `req.body`, `req.params`, `req.headers`,
  `req.query`, `req.ip`, `req.cookies`, `res.setHeader`, `res.end`,
  `res.redirect`, `res.cookie`, `res.status`, `res.once('close')`, and
  `res.write` for streams. `withTransaction()` swaps `res.end` to hold the
  response until the commit.

The README also promises Express 5 path syntax (`{/:id}`, `/*name`).

## What the spike found

### 1. Paths mean other things in Hono

The same path, on both:

| Path              | URL              | Express 5                     | Hono                     |
| ----------------- | ---------------- | ----------------------------- | ------------------------ |
| `/health{/:type}` | `/health/live`   | 200 `{ type: 'live' }`        | 404                      |
| `/{*splat}`       | `/a/b`           | 200 `{ splat: ['a','b'] }`    | 404                      |
| `/files/*path`    | `/files/a/b.txt` | 200 `{ path: ['a','b.txt'] }` | 404                      |
| `/:file.:ext`     | `/report.pdf`    | 200 `{ file, ext }`           | 200 `{ 'file.:ext': … }` |
| `/users/:id`      | `/users/42/`     | 200                           | 404 (strict by default)  |
| `/Users/:id`      | `/users/42`      | 200 (not case sensitive)      | 404                      |

Our own `/health{/:type}` route does not match in Hono. To keep apps working,
we must turn Express paths into Hono paths. Simple cases map (`{/:id}` to
`/:id?`), but groups like `{.:ext}` or `{/a/:b}`, named wildcards that give
a `string[]`, and `/:file.:ext` have no Hono form. For those we must match
with `path-to-regexp` ourselves, and then Hono's router does nothing for us.

### 2. Mounting works another way

- Express `app.use('/assets', x)` takes the mount path off `req.url`, and
  sets `req.baseUrl`. Hono's `app.route('/assets', sub)` does not: the sub app
  sees `/assets/app.js`. `express.static`, Vite and nested routers need the
  short URL.
- Express `app.use('/api', mw)` runs for `/api/users`. Hono's
  `app.use('/api', mw)` only runs for `/api`; it needs `/api/*`.
- Express has error middleware (four arguments), `next('route')` and
  `next('router')`. Hono has `app.onError()` and `await next()`.

### 3. A bridge can run Express middleware on Hono

With `@hono/node-server`, a Hono handler gets the Node `req` and `res` in
`c.env.incoming` and `c.env.outgoing`. It can write to `res` and return
`RESPONSE_ALREADY_SENT`. So one Express handler can be wrapped:

```js
function fromExpress(handler, { mountPath = '' } = {}) {
  return async (c, next) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    // res.json(), req.ip and the rest live on Express' prototypes,
    // which read settings like `trust proxy` from an Express app.
    Object.setPrototypeOf(req, expressApp.request);
    Object.setPrototypeOf(res, expressApp.response);
    req.params = c.req.param();
    // ... set req.baseUrl and cut mountPath off req.url ...
    // (Short version: the spike also waits for 'close' and removes the
    // listeners.)
    const result = await new Promise((resolve, reject) => {
      res.once('finish', () => resolve('sent'));
      handler(req, res, (err) => (err ? reject(err) : resolve('next')));
    });
    return result === 'next' ? next() : RESPONSE_ALREADY_SENT;
  };
}
```

With this, `cookie-parser`, `helmet`, `express.json()`, `res.cookie()`,
`req.ip`, errors, a streamed event stream and `express.static` under a mount
path all worked. `AsyncLocalStorage` context also went through.

But look at what it needs: the `express` package (for its prototypes and
settings), Express' path matching, URL rewriting for mounts, and Express'
`next()` rules. That is Express, with Hono in the middle. And the two worlds
do not mix well:

- Hono middleware that changes the response (`c.res`) does nothing to a
  response from the bridge, since it went straight to `res`. In the spike,
  `secureHeaders()` set no headers on it, also when it was added first.
- `c.req.json()` fails with "Body is unusable" after `express.json()` has
  read the body.
- Express routers from apps and other packages (`auth.createRouter()`,
  `postgres-admin`, `sync-engine`) still route inside themselves with
  Express' router.
- `Sentry.expressIntegration()` is made for Express' router. With Hono doing
  the routing, we expect it to lose the route names (not tested in the
  spike). Then we must move to Sentry's Hono support, and that changes
  `@devmoods/sentry`.

### 4. Speed

`autocannon`, 50 connections, 5 s, 50 routes, `cookie-parser` + `helmet` +
`express.json()` before a JSON route, one run each on a laptop:

| Setup                               | req/s  | p99  |
| ----------------------------------- | ------ | ---- |
| Express 5                           | 26 546 | 2 ms |
| Hono + the bridge                   | 25 477 | 3 ms |
| Hono only, no middleware (not fair) | 47 690 | 1 ms |

With the same middleware, the bridge is a bit slower than Express. Hono is
only faster when the Express middleware is gone, and that is an API change.
In a real request, Postgres takes far more time than either router.

### 5. Other runtimes

Hono's big win is running on Bun, Deno and Workers. This package needs Node
anyway: `node:http`, `AsyncLocalStorage`, `pg`, `redis`, Faktory, `argon2`,
`bcrypt`, Node streams in SSR, and `engines: node >=26`. So we would not get
that win.

## What would it take with an API change?

A real move to Hono is a new major version, not an internal change:

- Handlers get `c` (or a Web `Request`) and return a `Response`, not
  `(req, res, next)`. Every app handler, `route()`, `createRouter()`,
  `withTransaction()`, auth, CSRF, rate limits, SSE and the test helpers
  change.
- Paths use Hono syntax. `ExtractParams` and the OpenAPI code change.
- `express.static`, `helmet`, `cookie-parser` and `express.raw()` are
  replaced with Hono's middleware or our own.
- `@devmoods/sentry`, `postgres-admin` and `sync-engine` move too.
- Both example apps are rewritten.

`withTransaction()` would get simpler (hold the `Response` object instead of
swapping `res.end`), and the response types would be better. That could be
worth it some day, but it is a big rewrite of every app.

## The prototype: `trips` on Hono

To see what a major on Hono costs, `@devmoods/express-extras/hono` has the
features `examples/trips` needs, and `trips` runs on it. Express apps are not
changed: `cabins` and all the Express tests still pass.

How it is built:

- Auth, CSRF and rate limits only read a small part of the request (method,
  path, headers, cookies, `ip`, `host`, `protocol`) and write cookies,
  headers and redirects. They are now typed with `HttpRequest` and
  `HttpResponse` (`src/http.ts`). Express' `req` and `res` already fit, and
  the Hono entry makes one from `c`, with `trust proxy` like Express
  (`proxy-addr`). So both use the same code, and the login providers run
  unchanged.
- Shared parts moved out of the Express code: `createLifecycle()` (start,
  health, shutdown), `createRateLimiter()`, `sseResponse()` (an event stream as
  a Web `Response`), `schemaMetadata()`, `logError()`.
- `createRouter()` on Hono has the same `get(path, schemas, ...middleware,
  handler)`, the same return values, and gives `(req, c)`. sync-engine has a
  Hono router in `@devmoods/sync-engine/hono`.

What changed in `trips`: 4 files and about 45 lines, nearly all in
`src/api/index.ts` (imports, `generateCsrfToken(c)`, static files, and adding
the API router after its routes). The handlers did not change: they take
`{ params, body }` and return values, as before.

What got better:

- No `mount()`. Hono keeps the full paths, so the `routes` command finds all
  16 routes by itself.
- `withTransaction()` keeps the `Response` until the commit: about 25 lines,
  against about 120 that swap `res.end` on Express.
- Event streams are a `Response` with a stream, with no socket events.
- `createTestClient(app)` works as before.

What was harder than it looks (all fixed, and tested):

- Hono copies a router's routes when it is added, so it must be added after
  its routes.
- `use('/a/b/*')` also matches `/a/b`. Registering both `/a/b` and `/a/b/*`
  ran the rate limits twice.
- Headers set with `c.header()` are lost on a `Response` a handler makes
  itself. Making `c.res` early fixes that, but cost 20% speed. Now the router
  merges them, and `before()` adds the security headers after.
- `serveStatic()` calls `onFound` after it made the response, so a
  `Cache-Control` set there was lost.
- Hono's `accepts()` never matches `*/*`, and an app without `onError()`
  answers errors with plain text and `console.error`.

Speed, the same small app on both (`impress()`, `before()`, a typed route
that checks params, no database), autocannon, 50 connections, 5 s, two runs:

| Stack                 | req/s           | p99    |
| --------------------- | --------------- | ------ |
| `express-extras`      | 16 832 – 17 669 | 5–6 ms |
| `express-extras/hono` | 15 336 – 15 962 | 5–6 ms |

Hono is about 9% slower here. The Web `Headers` and `Response` objects cost
more on Node than writing to `res`.

Not done:

- `cabins`: SSR runs Vite's connect middleware, the Stripe webhook uses
  `express.raw()`, and `postgres-admin` and `createDocsRouter()` are Express.
  They need a port or the bridge from above.
- Calls in the same process that run as the same user (`createAppFetch()` in
  SSR loaders) work on Express only.
- The Google and email and password providers run through the same adapter,
  but only the passwordless one is tested on Hono.
- `@devmoods/sentry` has no Hono setup.

Breaking for apps that move, besides the handler and path syntax:
`authorize` in sync-engine gets a `SyncRequest`, not Express' `Request`, so a
type annotation with `Request` must change.

## What we can do now, with no API change

Apps can already mount a Hono app inside the Express app, if they want Hono
for a part of it:

```js
import { getRequestListener } from '@hono/node-server';

// Before app.use(before(...)), with its own before() that does not read
// the body, like the Stripe webhook in examples/cabins.
app.use(
  '/hono',
  before({ json: false, csrf: true, auth }),
  getRequestListener(hono.fetch, { overrideGlobalObjects: false }),
);
app.use(before({ csrf: true, auth }));
```

In the spike, the Hono app got the short path (`/hello/kari`), read the JSON
body, and saw the `AsyncLocalStorage` context from middleware before it. A
404 from Hono ends the request; it does not go on to the next Express
handler. Use `overrideGlobalObjects: false`, or `@hono/node-server` replaces
the global `Request` and `Response`.

Mind the order with `before()`. By default it runs `express.json()`, which
reads the body. Tested with a JSON `POST` and `before({ csrf: true })`:

| Where the Hono app is mounted                  | No CSRF token | With token            |
| ---------------------------------------------- | ------------- | --------------------- |
| After `app.use(before())`                      | 403           | 500, Body is unusable |
| Before `app.use(before())`                     | 200, no check | 200                   |
| Before, with its own `before({ json: false })` | 403           | 200                   |

So use the last one. Hono then reads the body itself, and CSRF still runs.
Auth should run the same way, since it does not read the body, but the spike
did not test it.

## Recommendation

Do not put Hono under the current API: that is Express with Hono in the
middle.

As a new major, it works: the prototype runs `trips`, and the app code barely
changed. But it does not pay much back. It is a bit slower, it has its own
pitfalls, and `cabins` (SSR, Stripe, admin) is the hard part that is not
done. Go for it if Web `Request`/`Response` handlers and Hono's ecosystem
are worth that. Otherwise stay on Express 5.
