# Router and routes

`@devmoods/express-extras` has its own fast router, built on `node:http`. It
does not need `express`. Normal Connect middleware, `(req, res, next)`, works:
`helmet`, `cookie-parser`, `serve-static`, `body-parser` and
`vite.middlewares`.

## Apps and routers

`impress()` makes an app and `createRouter()` makes a router. Both are a
callable `TypedRouter`. Mount a router with `use()`:

```typescript
const app = impress();

const api = createRouter();
app.use('/api/v1', api);
api.use('/users', usersRouter);
```

A router has `get()`, `post()`, `put()`, `patch()`, `delete()` and `all()`.

For `/api/v1/users/42?tab=posts`, the users router sees
`req.baseUrl` as `/api/v1/users`, `req.url` as `/42?tab=posts` and
`req.path` as `/42`. The router takes the prefix from the raw path,
so `%2F` in a mount parameter stays `%2F` in `req.baseUrl`.

`req.accepts(['html', 'json'])` checks the current `Accept` header against
the types you pass in. It returns the best match or `false`. With a missing
or blank header it returns the first type. The router keeps up to eight
parsed headers across requests. It only keeps headers with a comma and at
most 256 UTF-16 code units.

Responses share the functions for `res.status()`, `res.append()`, `res.cookie()`,
`res.json()`, `res.send()` and `res.redirect()`. Middleware can replace a method
on one response, even before a mounted router handles it. Keep request data
off the functions themselves.

A `GET` route also handles `HEAD` requests. For `HEAD`, `res.send(string)` and
`res.json()` count the UTF-8 bytes for `Content-Length` without making a buffer
for the body. The handler still runs and `res.json()` still calls `JSON.stringify()`.

## Paths

Paths use the Express 5 syntax:

- `/:id` is a param.
- `{/:id}` is an optional part.
- `/*path` is a named wildcard. The param is a `string[]`.
- `/{*path}` is the same, but also matches `/`.

Routes and middleware match in registration order. If a path matches both
with and without an optional part, it counts as one match per registration.

The router decodes path params into a copy of the current `req.params`.
For example, `/files/*path` matches `/files/a%2Fb/c` with
`req.params.path` set to `['a/b', 'c']`. Each match of this wildcard gets
its own array.

## Typed routes

Give a schema for the request and the response, and the handler gets a typed
`req.body`. Leave out `{}` when you need no schema. Return the response body:

```typescript
router.put(
  '/posts/:id',
  {
    request: type({ title: 'string' }),
    response: type({ id: 'string', title: 'string' }),
  },
  async (req) => {
    return { id: req.params.id, ...req.body };
  },
);
```

The schemas are [Standard Schema](https://github.com/standard-schema/standard-schema),
like [arktype](https://arktype.io/), or JSON Schema with
[`jsonSchema()`](https://json-schema.org/). A request that does not match gets
`400`. The body has one key per invalid field, like `"a.b"`, and `"/"` for
the root.

`jsonSchema()` loads Ajv on its first call and compiles the schema right away.
This can happen when you set up routes, including the built-in auth routes.
It throws on keywords that Ajv does not know. Pass the ones you use, like
`jsonSchema(schema, { keywords: ['$enumNames'] })`. Schemas with the same set
of keywords share one Ajv, so make each schema once, like at the top of a module.

- Return `[status, body]` or `[status, body, headers]` to set the status. It
  is only read like this when `status` is an integer from 100 to 599, and
  `headers` is a plain object. Other arrays, like `[200, 201]`, are sent as
  JSON.
- Final handlers on `app.get()`, `app.post()` and the others are always wrapped
  in `asyncMiddleware()`. Their return value is sent, and CSRF is checked.
- `before()` sets `req.body` to `{}` when a body parser is on.
- `route()` params are `string | string[]` unless you type them.

## Errors

`errorHandler()` answers with
[RFC 7807 Problem Details](https://tools.ietf.org/html/rfc7807):

- An `ApiError`, like `NotFound()` or `makeError(418)`, gets its own status.
- `DoesNotExistError` gives `404`, `IntegrityError` `409` and `InvalidToken`
  `401`.
- The `409` for a broken constraint has no values from the database. Postgres
  puts them in the `detail` of the error: for a `CHECK` or `NOT NULL`
  constraint, the whole row. `logError()` leaves them out too. `onError` gets
  the original error, with `detail`.
- A 4xx error that is safe to show (`expose === true`), like bad JSON from
  `body-parser`, gets its own status.
- Other errors give `500` with an empty `detail`.

4xx errors are logged at `warn`. Other errors are logged at `error`, which also
sends them to Sentry when `SentryLoggerAdapter` from `@devmoods/sentry` is a
logger output. `onError` replaces this logging.

### Error messages in the browser

`getProblemMessage(problem)` from `@devmoods/express-extras/client` gives a
message for the user from the body of an error response: the `reason` of
`BadRequest('message')`, else the first message from a failed validation of
the request, else the `detail`. It gives `undefined` when there is none, so
the app can use its own. It has no Node.js imports, so client code can use it:

```typescript
import { getProblemMessage } from '@devmoods/express-extras/client';
import { HttpError } from '@devmoods/fetch';

export function getErrorMessage(error: unknown) {
  if (error instanceof HttpError) {
    return getProblemMessage(error.response.jsonData) ?? 'Something went wrong';
  }
  return 'Could not reach the server';
}
```

### Errors in other protocols

`toProblem(error)` gives the problem `errorHandler()` would answer with, and
`logError(error)` logs the error like `errorHandler()` does. Use them to
answer errors in another protocol, like JSON-RPC, in the same way:

```typescript
import { logError, toProblem } from '@devmoods/express-extras';

try {
  result = await method(params);
} catch (error) {
  logError(error);
  const { status, title, detail } = toProblem(error);
  return {
    jsonrpc: '2.0',
    id,
    error: { code: status, message: detail || title },
  };
}
```

The log lines have the request context, like the request id, when it runs
inside a request.

## Files

`sendFile(req, res, filePath, options?)` streams a file, with `send`:

```typescript
app.get('/{*splat}', async (req, res) => {
  await sendFile(req, res, 'index.html', { root: 'dist/client' });
});
```

`staticMiddleware()` serves a folder, and `rawParser()` gives the raw body.

## Fetch handlers

`fetchHandler()` mounts a handler that takes a Fetch `Request` and gives a
`Response`, like Hono, tRPC's fetch adapter, GraphQL Yoga or Better Auth:

```typescript
router.all(
  '/fate{/*rest}',
  fetchHandler((request) => fate.handleRequest(request)),
);
```

- The `Request` has the body, also when `before()` has parsed it.
  `jsonParser()`, `urlencodedParser()` and `rawParser()` keep the bytes they
  read. After another body parser, like `express.json()`, the body is empty.
- `request.signal` is aborted when the client goes away.
- The `Request` has the full URL, also when the handler is mounted on a path.
  Tell the handler its path (like `basePath()` in Hono).
- The status, the headers and every `Set-Cookie` of the `Response` are sent.
  Cookies set before, like the CSRF cookie, are kept.
- A body that is a stream is sent as it comes, like server-sent events. When
  the client goes away, the stream is cancelled, and nothing is logged at
  error level.
- An error from the handler goes to `errorHandler()`.

`createFetchRequest(req, res)` and `sendFetchResponse(res, response)` do each
half, if you need more control.

`createFetchRequest()` fills the headers on the `Request` directly for GET,
HEAD and requests a parser has read. It still uses a separate `Headers` object
when any value is an array, so Fetch normalizes the joined values. For an
unread body it checks the headers before it starts reading the stream.

Call `createFetchRequest(req, res, { bodyAfterParsing: text })` to use your
own string when `req.readableDidRead` is true. It uses UTF-8, sets
`Content-Length` in bytes and removes `Content-Encoding`. It keeps any
existing `Content-Type`. The option has no effect on an unread stream or
on a GET or HEAD request.

## Routes and OpenAPI

`parseRoutes()`, `toOpenAPISpec()`, `createDocsRouter()` and the `routes`
management command list the routes of an app or a router. They find mounted
routers by themselves:

```typescript
api.use('/docs', createDocsRouter(app, { version: 1 }));
```

```bash
bin/server manage routes
bin/server manage routes --openapi > openapi.json
```

The OpenAPI spec has the routes with paths under `/api/`. Set `pathPrefix` to
change it, or `'/'` for all routes:

```typescript
toOpenAPISpec(app, undefined, { pathPrefix: '/v2/' });
api.use('/docs', createDocsRouter(app, { version: 1 }, { pathPrefix: '/' }));
```

```bash
bin/server manage routes --openapi --path-prefix /v2/
```

An optional part, like `{/:id}`, gives two paths: one with it and one without.
You can also pass one router in place of the app. The paths are then relative
to it.

The spec has the schemas of `jsonSchema()`, and of libraries with
[Standard JSON Schema](https://standardschema.dev/json-schema)
(`~standard.jsonSchema`), like arktype, Zod 4 and Valibot. `request`, `query`
and `params` show the input of a transform, and `response` the output. A
schema that can not be converted gets `{}`.

### Errors in the spec

Each route has `400`, `4XX` and `5XX`, with the schema `Problem`: the body that
[`errorHandler()`](#errors) answers with. After a failed validation, `reason` has
the messages for each field, in `body`, `query` or `params`. `BadRequest()` can
also give a message, or an object with other keys. An error can have more fields,
from the payload of `makeError()`, like `code` when the CSRF check fails. Their
type is `unknown`.

`manage generate-api` makes a type `Problem` of it:

```typescript
import { type Problem } from './types/api-gen/types.gen.js';

export function getFieldErrors({ reason }: Problem) {
  return typeof reason === 'object' ? reason.body : undefined;
}
```

The spec does not say which statuses a route gives, like `404` or `409`.

If your app answers errors in another way, give `createDocsRouter()` your own
`Problem`. `toOpenAPISpec()` and `manage routes --openapi` always have the one
above:

```typescript
const components = {
  schemas: {
    Problem: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
  },
};
api.use('/docs', createDocsRouter(app, { components }));
```

### The auth routes in the spec

The built-in routes of `auth.createRouter()` have the status they answer with, and
a schema when they answer with JSON. Routes in your own `AuthProvider` have what you
give them. Two things are not in it:

- The fields of the user in `GET /me` and `POST /token/refresh`. Only your
  `filterUser` knows them, so the user is an object with any fields.
- What a browser gets when it asks for HTML. `POST /logout`,
  `POST /passwordless/login` and `GET /google/callback` then answer with a
  redirect, or for Google with `AUTH_COOKIE_SAME_SITE=strict` a page that
  sends the browser on. When Google sends an error to the
  callback, it always redirects to the login page.

## Not like Express 5

- Routes are case-sensitive.
- A wildcard (`/*name`) must be last in the path.
- A wildcard does not keep a trailing slash: `/files/a/` gives `['a']`, not
  `['a', '']`.
- Express 4 syntax (`/:id?`, `*`, regex groups) is read as plain text, and
  does not throw.
- No automatic `OPTIONS` and `Allow` responses.
- No `next('route')` or `next('router')`.
- No ETag or `304` in `res.send()`.
- Changing `req.url` in a middleware does not match later routes again.
- `req.query` is parsed once, when the request comes in. Changing `req.url`
  does not change it.
- `res.redirect()` encodes `\` as `%5C`, since browsers read it as `/`. It
  does not check that the URL stays on your site: check a URL from the user
  yourself.

Moving from Express? See "No more `express`" in [Upgrading](upgrading.md).
