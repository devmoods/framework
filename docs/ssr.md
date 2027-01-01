# Server-side rendering

`createSsrMiddleware()` from `@devmoods/express-extras/vite/ssr` calls
`render(req, options)` in your `src/entry-server.tsx`. See
[`examples/cabins`](../examples/cabins) for a full app.

## Set it up

`createSsrMiddleware()` is synchronous, and does no I/O when it is made. So you
can mount it on an app at module level, and management commands do not start
Vite or read the build manifest.

To start before the app listens, and close Vite at shutdown, give it to
`impress()` as a resource:

```typescript
const app = impress({
  resources: [
    // ssr is made below, since it needs app.server. This runs at start().
    { name: 'ssr', start: () => ssr.start(), stop: () => ssr.stop() },
  ],
});

// ... the API routes

const ssr = createSsrMiddleware({
  // For HMR with the dev server
  server: app.server,
  // render() gets it as options.getInitialData
  async getInitialData() {
    return { user: auth.useCurrentUser() };
  },
});
app.use(ssr);
app.use(notFound());
app.use(errorHandler());
```

Without `start()`, as in tests, it starts on the first request.

In production, `start()` imports `dist/server/entry-server.js`, so the first page
does not wait for it. If the import fails, the error is logged, the app still
starts, and each page tries the import again. That helps when the file was
missing, but Node keeps an error that the module itself threw: then the pages
fail until the app starts again.

The middleware reuses the module while the path stays the same and reads its
`render` export for each page. Calling `stop()` clears the middleware's
reference to the module. Node still has its own module cache. With the Vite
dev server enabled, the middleware asks Vite for the module on each render.

## Caching of JS and CSS

In production, the middleware serves `dist/client`. Files that Vite gave a hash
in the name, like `assets/index-CaLz5gig.js`, are sent with
`Cache-Control: public, max-age=31536000, immutable`. Browsers then keep them,
and do not ask for them again on the next page load. All other files, like those
from `public/`, get `public, max-age=0`.

- The file must be in the Vite manifest and have the default `-[hash]` name of
  Vite. If you set `entryFileNames` or the like, keep `-[hash]` last in the name,
  and never use names like `-Settings.js` with no hash: 8 characters with an
  upper case letter, a digit or `_` are read as a hash.
- A response with `Set-Cookie` gets `public, max-age=0`. That is so for a
  request with no `aid` cookie, when `before()` sets one. An error, like `416`
  for a wrong `Range`, gets it too.
- `public` lets a CDN keep the files too, also when the app has a login in front
  of the page. To change it, set `Cache-Control` in a middleware before this one.

## render()

Return a `Response` with the whole document as a stream from
`renderToReadableStream()`, and the server streams it to the browser. The
status, headers and `Set-Cookie` of the `Response` are sent. Return or throw a
`Response` to redirect.

```tsx
export async function render(req: Request, options: SsrRenderOptions) {
  const context = await query(req); // the loaders run here
  if (context instanceof Response) {
    return context; // a redirect
  }
  const stream = await renderToReadableStream(<Document />, {
    nonce: options.nonce,
    signal: req.signal,
    bootstrapModules: options.assets.scripts,
    bootstrapScriptContent: `window.store = ${json}`,
  });
  return new Response(stream, {
    status: context.statusCode,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
```

- `options.assets` has the URLs of the client entry (`scripts`), the modules it
  imports (`modulePreloads`) and the CSS (`styles`). Load the CSS with
  `preinit(href, { as: 'style', precedence: 'default' })` from `react-dom`, so
  it is in `<head>` before the page shows. With the dev server, `styles` is the
  CSS that the server modules import, so the page has its styles before the JS
  runs.
- Render `<title>` and `<meta>` where they belong. React puts them in `<head>`.
- The client hydrates the whole document:
  `hydrateRoot(document, <Document />)`. Import `@vitejs/plugin-react/preamble`
  first in the client entry, for HMR.
- Put `nonce={options.nonce}` on every inline `<script>` you render. React adds
  it to its own.
- The status is sent with the first byte. Do redirects, 404 and auth in the
  loaders, before `renderToReadableStream()`.
- `options.csrfToken` is the CSRF token for the page (see [CSRF](csrf.md)).
- `options.fetch()` calls the app in the same process, with no HTTP request.
  Use it in loaders on the server in place of calls to your own API. A path is
  read from the origin of the page. The call runs as the visitor of the page:
  it gets the request id and the logged-in user of the page request, so auth
  does not run again. See [Calling the app in the process](app-fetch.md).

## The old way: HTML strings

`render()` can still return `{ html, context, status }`. Then render
`{options.placeholders}` once, as a text child in `<head>`, and the server swaps
it for the head HTML: title, meta, links, scripts, CSS and JS. The server logs a
warning when the page has no `options.placeholders`.

This renders the page twice, and sends nothing before all of it is done, so
use the `Response` if you can.
