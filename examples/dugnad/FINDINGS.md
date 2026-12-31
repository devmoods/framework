# What was hard

Notes from building this app with fate 2.5, express-extras 0.84,
`@devmoods/postgres` 0.13 and `@devmoods/ui` 2.26. Each point says what
happened and what the app does about it. The issues on the trackers have
the details and a suggestion each.

About 3700 lines in all. About 800 of them are glue that the frameworks
could give: the fate source for postgres (500), the live bridge (190), the
Express to Fetch bridge (66) and the error mapping (59).

## express-extras

Update on 1 and 2 below. express-extras now has `fetchHandler()` and
`sendFetchResponse()`. Its parsers keep the body bytes. Dugnad still
copies the response itself and passes the parsed JSON as UTF-8 to
`createFetchRequest()` in `src/api/fate.ts`.

1. **No way to mount a Fetch handler.** fate, Hono, tRPC's fetch adapter and
   most new libraries take a Fetch `Request` and give a `Response`.
   `createFetchRequest()` does the first half. The second half,
   `sendResponse()` in `src/vite/ssr.ts`, is private. The app copies the
   status, the headers and the body stream itself (`src/api/fate.ts`).
2. **`before()` reads JSON bodies, and then `createFetchRequest()` sends an
   empty body.** The app puts `req.body` back as JSON. A body that is not
   JSON would be lost.
3. **A closed stream is logged as an error.** When the browser closes a live
   view, `pipeline()` rejects with `ERR_STREAM_PREMATURE_CLOSE`, and the
   error handler logs it. The app catches it.
4. **Modules read the config when they are imported.** Most modules do
   `const logger = getLogger()` at the top, and that reads `LOG_LEVEL`. The
   fate Vite plugin imports the server module to write the client, in Vite
   and in Vitest. That throws "access before init" unless the module imports
   `config.js` first (`src/fate/server.ts` does, with a comment).
5. **The error mapping is only for REST.** `errorHandler()` turns
   `DoesNotExistError`, `IntegrityError` and `ApiError` into the right
   status, but `convertToAPIError()` is private. Other protocols need the same
   mapping (`src/fate/errors.ts`). Errors that fate catches never reach the
   error handler, so they are not logged and do not go to Sentry: fate only
   says "Internal server error".
6. **No live bridge.** fate's live bus is in memory. The event stream
   backends have what is needed to share it between processes, but each app
   would write `src/fate/live.ts` again.

## @devmoods/postgres

7. **`Promise.all` in a transaction throws, and often only in the tests.**
   Two queries at once in a transaction throw
   `ConcurrentTransactionQueryError`. fate runs the parts of a request at
   the same time. That works on the pool, but inside a test with
   `isolate.transaction` it is all one transaction, so it fails there first.
   The source runs the queries one by one when there is a transaction.
8. **No fate source.** fate ships sources for Prisma and Drizzle. Plain SQL
   needs a source with keyset paging, limits per parent for nested lists,
   counts and access rules for every path (`src/fate/postgresSource.ts`).
   fate's own helpers for this are not exported.
9. **`testIsolation` papercuts.** `isolate.transaction()` takes the test
   context, so it does not work with `test.each`. `isolate.db()` drops the
   database when the test function returns, before `onTestFinished` hooks,
   so a resource that holds a connection (a `LISTEN`) must be stopped inside
   the test. No example used `isolate.db()` before this one.
10. **`now()` orders rows made in one transaction at random.** A list ordered
    by `created_at DEFAULT now()` falls back to the random id for rows made
    in one transaction, like a seed or a test. The tables use
    `clock_timestamp()`. A note in the docs would help.

## @devmoods/ui

All five were fixed in 2.27 and 2.28, and the app uses the fixes.

11. **`formatDate()` does not read `LocaleProvider`.** It gave `2026-12-19`
    unless the locale was passed. Now `useFormat()` gives the format
    functions with the locale from `LocaleProvider`, which `Day` uses.
12. **The calendar mixes languages.** With `nb-NO`, the dates were Norwegian
    but the labels "today" and "outside current month" English. Now the
    words follow the locale.
13. **The app header puts its children on a second row on phones.** Now
    `ResponsiveSidebarAppHeader` takes `actions`, which stay on the row with
    the menu button and the logo. The user menu is in `actions`. Since
    2.28, they stay on that row also with a long user name.
14. **`ErrorBoundary`'s `fallback` as a function trips the shared lint
    config** (`react/no-unstable-nested-components`). Now there is
    `FallbackComponent`, which the app uses.
15. **A toast needs a `description`.** Now a title alone type-checks.

## Tooling

16. **The shared oxlint config wants `interface`, and fate wants
    `Record<string, unknown>`.** An interface is not one, so the row types of
    the data views must be `type`, with the rule turned off for them.
17. **The example `tsconfig.json` has `declaration: true`.** fate's types can
    not be named in a `.d.ts` (TS2883), so the app turns it off. An app does
    not need declarations.
18. **`logger.error()` takes the error first, `logger.warn()` the message.**
    So it is `logger.error(null, 'message')` without an error, and an
    unknown `catch` value must be made an `Error` first.

## fate (not ours, for the record)

These go to the fate project, not to our trackers.

- An entity type from `Entity<typeof view, 'Name'>` has relations without
  `__typename`, so a client view of them is `never`, with no error until it
  is used. The fix is the third type argument (`Entity<..., { author: User }>`).
- Relations must be on the row type, or they are `never` too.
- `...userDataView.fields` loses the types of the fields.
- A list selection without `args` does not type-check. `true` must stay
  `true`, so list selections need `as const`.
- A view only sees its own fields: a spread view must be read with its own
  `useView`. Easy to get wrong, but the error message says what to do.
- A failed request stays in the cache, so "Try again" in an `ErrorBoundary`
  shows the same error and sends nothing. Call `client.clearFailedReads()`
  before the reset, as in `BoundaryFallback` in `src/frontend/LoggedIn.tsx`.
- `useRequest` suspends when the data is not in the cache. React 19 then
  shows the page at the earliest 300 ms after the fallback, also when the
  server answers in 10 ms. The pages load with `useIsLoaded()`
  (`src/frontend/useIsLoaded.ts`) first, so a first visit does not suspend.
- `useView` does not subscribe. Each live card needs its own `useLiveView`,
  so a board of 200 tasks is 200 subscriptions.
- A live view is read again only when a field it shows changed. A member who
  is removed keeps what is on the screen until then. No data leaks.
- fate keeps live connections in memory: sticky sessions are needed with
  more than one process.
- Errors that are not `FateRequestError` become "Internal server error",
  with no log. Up to 3.1 there was no hook either; since 3.2,
  `createFateServer({ onError })` gets them. There is no `CONFLICT` code,
  and the status of an error is not sent to the client.
- The input of a mutation is `any`, and `MutationDefinition` is not
  exported, so the app has a typing helper. (Since 2.8 the context type is
  inferred from `context()`.)
- The generated client must exist before `tsc`. Extending
  `.fate/tsconfig.json`, as the docs say, breaks a clean build: the plugin
  reads `tsconfig.json` before it writes that file.
- Two data views of one type (`User` and the viewer with more fields): fate
  reads every `User` by id, also for live views, with the one that has the
  most fields. With a stricter scope on the viewer, others came back as
  `null`, and a live view would delete them. Both now have the same scope.
- A cursor is the id of a row. When that row is deleted, or moved by a
  change to the field the list is ordered by, the next page can not be
  found. The source says "The list has changed. Load the page again." A
  cursor with the values of the row would not need the row.
- For nested lists fate looks for the cursor in all the rows, unless the
  source sets `nestedCursorApplied`. That is not in the docs.
- Up to 2.7, a live subscription was not checked when it was made: anyone
  who knew an id could subscribe, and see delete events and timing. Since
  2.8, `live.authorize` checks it, and the app uses it (`src/fate/server.ts`).
  A bus of its own must then have `listenScopedConnection`: without it, fate
  refuses every live list. And `recoverOnReconnect`, if it can not send the
  events a client missed.
- Composite keys are not supported: `project_members` has an extra `id`.
- Dates are typed `Date` but sent as strings, so the row types say string.
- Up to 2.7, the live control endpoint did not check that the caller owned
  the connection id. Since 2.8 the server gives each stream a secret. Since
  3.0 it always refuses old clients that put an id in the URL.
- A live connection keeps the user it had when it was opened. The app ends
  each one after 15 minutes at most (`live.session`), and then the session is
  checked again. So after a logout, a connection that is still open can get
  data until then. To delete a passkey closes all connections of the user at
  once. Access is checked on each read, so a removed member gets no new data.
- Releases come out most days, without npm provenance. The app pins a
  version. 3.3.0 came out on the day of the upgrade, so
  `pnpm-workspace.yaml` has an exception for it in
  `minimumReleaseAgeExclude`. Remove it when the version is a day old.
- 3.0 changed the protocol: field arguments, like `first` of a nested list,
  are sent in `selectionArgs`, not in `args`. A query must give its whole
  `input` to the source, and a mutation its `selectionArgs`, or nested lists
  are not paged (`read()` in `src/fate/server.ts`).

## What worked well

- `useRequest` with views in the components gave one request per page.
- Optimistic inserts and changes, with live appends from others, gave no
  doubles.
- `postgres.onCommit()` was the right tool to send live events and emails
  only for saved changes.
- `PostgresEventStreamBackend` made the multi-process live bus short.
- Passwordless auth, CSRF and the job queue worked with fate unchanged.
- `@devmoods/ui` covered every screen: app shell, dark mode, `OtpInput`,
  `DatePicker`, `Picker`, `useConfirm`, toasts, empty states.
