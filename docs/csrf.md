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
