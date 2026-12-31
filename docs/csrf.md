# CSRF protection

`before({ csrf: true })` checks all unsafe requests (not `GET`, `HEAD` or
`OPTIONS`) to everything that is registered after it. That includes plain
handlers, routers and unknown URLs. Use `exempt` for requests that need no
check:

```ts
app.use(
  before({
    csrf: { exempt: (req) => req.path === '/webhooks/deploy' },
  }),
);
```

`before()` still parses the JSON body of exempt requests. A webhook that checks
a signature of the raw bytes (Stripe does) must be registered before it, with
its own `before({ json: false })`.

`csrf()` is the same check as a middleware, for a part of the app. It can not
turn off the check of a `before()` that has run. `cookieName` and
`sessionIdentifier` must be the same in both.

## Strategies

There are two ways to check a request. Choose one per app.

- `double-submit` (default): a random token in an `httpOnly` cookie, signed
  with `CSRF_SECRET`. The client sends it in the `X-CSRF-Token` header. Get it
  from `generateCsrfToken()`, or from `options.csrfToken` in SSR. Call
  `assertCsrfConfig()` in `onStart`, so a server without `CSRF_SECRET` fails at
  start (see [Auth](auth.md#check-the-config-at-start)).
- `fetch-metadata` (opt-in): check the `Sec-Fetch-Site` and `Origin` headers
  that the browser sends. No secret, cookie, token or `/csrf` endpoint.

`csrf()` and `route()` use the strategy of `before()`. `csrf({ strategy })`
can choose another one for a part of the app.

### double-submit

Cookies with a `__Host-` or `__Secure-` prefix always set `Secure`.

In the browser, `createCsrfFetch()` from `@devmoods/express-extras/client`
gives a `fetch` that sends the token with each change. It has no Node.js
imports, so client code can use it. Get the token from a `/csrf` endpoint:

```ts
import { createCsrfFetch } from '@devmoods/express-extras/client';
import { createFetch } from '@devmoods/fetch';

// The server answers it with generateCsrfToken(). replaceInvalid gives a
// new token for a cookie that is not valid (e.g. after CSRF_SECRET is
// changed): the client can not remove the cookie itself.
// app.get('/api/v1/csrf', (req, res) => {
//   res.json({ token: generateCsrfToken(req, res, { replaceInvalid: true }) });
// });
const csrfFetch = createCsrfFetch({ url: '/api/v1/csrf' });

const apiFetch = createFetch({ fetch: csrfFetch, getRootUrl: () => '/api/v1' });
```

It fetches the token before the first change and keeps it. When the token
can not be fetched (offline, for example), the change throws, and the next
one tries again. A failed request for the token throws `HttpError` from the
`@devmoods/fetch` that express-extras uses. If your app has another major
version of `@devmoods/fetch`, `instanceof HttpError` in the app is false for
it.

With a token URL you can call `csrfFetch.preloadToken()` to start the
request early. It returns a promise that resolves when the token is ready.
Changes share the same request. If it fails, the preload and any changes
waiting for it reject. The next call that needs the token tries again.
With a `token` callback, `preloadToken()` does nothing.

A `403` from the check of the token has `code: 'csrf_token'` in the problem.
Then it gets a new token and sends the change once more: the cookie of the
token can be gone. Other `403`s, like a `Forbidden()` from the app, are not
sent again. With a token URL, `createCsrfFetch()` clones the request once
before the first send to keep the body for a possible retry.

Or give the token, like from the `<meta>` tag that SSR put in the page.
Then `createCsrfFetch()` sends the request once without cloning it and
returns any `403` to the caller.

```ts
const csrfFetch = createCsrfFetch({
  token: () =>
    document
      .querySelector('meta[name="csrf-token"]')
      ?.getAttribute('content') ?? '',
});
```

### fetch-metadata

```ts
app.use(
  before({
    csrf: {
      strategy: 'fetch-metadata',
      // Only needed for a frontend on another site
      trustedOrigins: ['https://app.example.com'],
    },
  }),
);
```

It checks unsafe requests like this (the same as Go's
`net/http.CrossOriginProtection`):

| `Sec-Fetch-Site`          | `Origin`                              | Result |
| ------------------------- | ------------------------------------- | ------ |
| `same-origin` or `none`   | any                                   | allow  |
| `same-site`, `cross-site` | in `trustedOrigins`                   | allow  |
| `same-site`, `cross-site` | other or missing                      | `403`  |
| missing                   | missing                               | allow  |
| missing                   | `PUBLIC_URL`, the request, or trusted | allow  |
| missing                   | other                                 | `403`  |

A request with neither header is not from a browser (a script, a Bearer
client, a test), or it is from a very old browser. It is allowed, also with a
cookie. The `SameSite` auth cookie protects old browsers.

Why use it:

- Less to set up and get wrong: no `CSRF_SECRET`, no `<meta>` tag, no token to
  fetch, and no old token in cached HTML or offline-first apps.
- Plain HTML forms work.
- Bearer and server-to-server clients need no `exempt`.

It is about as secure as `double-submit`, not more. Both block other sites,
also sibling subdomains (`same-site`), and XSS beats both. Good to know:

- Browsers send `Sec-Fetch-Site` only over HTTPS or to `localhost`. On plain
  `http://` (like a LAN IP in development) only `Origin` is checked. It must
  match `PUBLIC_URL` or the request origin, so set `PUBLIC_URL` and
  [`trust proxy`](client-ip.md) right. On a `403` the `csrf` logger logs the
  expected and the received origin.
- A frontend on another site (with `AUTH_COOKIE_SAME_SITE=none`) needs its
  origin in `trustedOrigins`.
- `assertCsrfConfig()` is not needed. `generateCsrfToken()` gives `''` and
  sets no cookie, so SSR gives an empty `options.csrfToken`, and a `/csrf`
  endpoint keeps working without `CSRF_SECRET`.
- Clients that still send `X-CSRF-Token` keep working. The header is not read.
  So you can switch the server first, and clean up the client later. Keep the
  `/csrf` endpoint while old cached clients call it.
- `createTestClient()` sends neither header, so its requests are allowed. Send
  `Sec-Fetch-Site: cross-site` to test a rejected request.
