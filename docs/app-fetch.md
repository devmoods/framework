# Calling the app in the process

`createAppFetch(app)` gives a `fetch()` that calls an app (or any `(req, res)`
handler) in the same process, with no port and no TCP connection. The body
streams, so event streams work too. The app runs in the async context of the
caller, so it sees the database transaction of the caller.

When it is called while a request is handled, the call runs as the same
visitor. It gets the request id, the logged-in user and the IP address of that
request, and the auth middleware does not check the token again.
`isSubrequest(req)` tells such a request apart.

[Server-side rendering](ssr.md) uses it for `options.fetch()`.

The app gets `req.rawHeaders` as alternating names and values from
`req.headers`, in object key order. This includes the host and, for a request
with a body, its length in bytes.

The app's response headers go straight into `response.headers`, including
headers set with `writeHead()`. Each `Set-Cookie` stays separate. Use
`response.headers.getSetCookie()` to read them. The response leaves out
`Connection`, `Keep-Alive` and `Transfer-Encoding`.

## Tests

`await createTestClient(app)` from `@devmoods/express-extras/vitest` uses it
too, so tests need no port. Pass a `Server`
(`createServer(app)`) to test over HTTP, for example for something that needs a
real socket or a port in `response.url`.
