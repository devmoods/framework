# Dugnad

Share the work of a dugnad: a day when the people of a housing co-op clean,
paint and rake together. Make a dugnad, add the neighbours by email, put up
the tasks, and let people take one each. Everybody sees the changes of the
others at once.

This example tries out [fate](https://fate.technology) on express-extras,
`@devmoods/postgres` and `@devmoods/ui`. fate is a data client in the style
of Relay: each component says which fields it needs, fate gets them in one
request, keeps them in a cache, and keeps the screen up to date. What was
hard is in [FINDINGS.md](FINDINGS.md).

## What it shows

| What                                                                 | Where                                         |
| -------------------------------------------------------------------- | --------------------------------------------- |
| fate's native HTTP protocol, mounted in an express-extras router     | `src/api/fate.ts`                             |
| Data views: what the client may ask for, with a hidden email         | `src/fate/views.ts`                           |
| A fate source for `@devmoods/postgres` (fate has Prisma and Drizzle) | `src/fate/postgresSource.ts`                  |
| Access per project, in the source and in the mutations               | `src/fate/sources.ts`, `src/fate/server.ts`   |
| Mutations with arktype input, in a transaction                       | `src/fate/server.ts`                          |
| The errors of express-extras and postgres as fate errors             | `src/fate/errors.ts`                          |
| Live views in more than one process, over PostgreSQL `NOTIFY`        | `src/fate/live.ts`                            |
| Live events and emails sent only when the transaction commits        | `write()` in `src/fate/server.ts`, `live.ts`  |
| Views in the components, optimistic changes, live lists              | `src/frontend/views.ts`, `src/frontend/pages` |
| The fate client with the CSRF token of express-extras                | `src/frontend/fate.ts`, `src/frontend/api.ts` |
| Login with only an email, and a fate client per login                | `src/frontend/session.tsx`, `LoggedIn.tsx`    |
| Login with a passkey, and a panel to add and delete them             | `src/api/passkeys.ts`, `Passkeys.tsx`         |
| `@devmoods/ui`: app shell, dark mode, `OtpInput`, `DatePicker`       | `src/frontend`                                |
| Tests of the protocol, access, paging and live views over SSE        | `src/__tests__`                               |

## Run it

You need PostgreSQL and Redis.

```bash
pnpm install && pnpm run build # in the repo root, once
cd examples/dugnad

createdb express_extras_dugnad
cp .env.example .env
bin/server manage migrate up
bin/server manage seed

# The API and the client, on http://localhost:5175
pnpm run start
```

Log in as `ola@example.com`, `kari@example.com` or `nils@example.com` to see
the demo dugnad. Any other email makes a new account. Open a second browser,
log in as somebody else, and take a task: the first browser shows it.

The login code comes by email. Emails are saved as text files in
`.cache/emails`. To read the newest one:

```bash
cat "$(ls .cache/emails/*.txt | tail -1)"
```

To send them to [Mailpit](https://mailpit.axllent.org) on port 1025, leave
`EMAIL_DIR` in `.env` empty.

## How it fits together

- The client sends fate requests to `POST /api/v1/fate`, with the CSRF token
  and the session cookie of express-extras. In `src/api/fate.ts`, the app
  builds one Fetch `Request` per POST, including live subscriptions.
  It passes the JSON that `before()` parsed to `createFetchRequest()`
  as a string in `bodyAfterParsing`. That gives fate UTF-8 even when
  the client sent JSON in another charset.
- When fate loads tasks for several projects together,
  `src/fate/postgresSource.ts` groups the rows by project in one pass.
  Each project gets its tasks in the requested order.
- The live views are server-sent events from `GET /api/v1/fate/live`. A
  mutation tells fate what changed (`live.bus.update('Task', id)`), and fate
  reads the object again for each viewer, with their access, and sends it.
- Each task card subscribes to its own updates. For the tasks that fate
  checks together in one live POST, `src/fate/server.ts` makes at most one
  query for the IDs the viewer may read. A task's list of comments shares
  that check. If the query fails, fate refuses those subscriptions. The
  next request checks again.
- In `ProjectPage.tsx`, the board reads only the status of each task to
  group the cards. A new comment updates the count on its card without
  grouping all the tasks again.
- When the board moves a task to another column, React can skip the other
  cards that keep the same fate reference (`src/frontend/components/TaskItem.tsx`).
- When a project is deleted or a member leaves or is removed, `src/fate/live.ts`
  sends one PostgreSQL notification per affected task after commit. It sends
  up to 200 in one query. If that query fails, the app logs the error and
  continues with the next batch. Live views can miss the failed batch.
- In `ProjectPage.tsx`, Remove and Leave read the project's member list on
  click, before asking for confirmation. The rows share the same handler,
  so React can skip unchanged members when a task or a neighbour is added.
- In `TaskPage.tsx`, the list passes the same delete function to every
  comment. When a reply arrives, React can skip comments with the same
  fate ref. Each comment still reads its own data with `useView`.
- The pages wait for their data with `useIsLoaded()` before they call
  `useRequest()`. If a page suspends, React waits until 300 ms after it
  showed the fallback before it shows the page, also when the data came
  sooner. Data that is marked stale in the cache can still suspend.
- On “My tasks”, `MyTasksPage.tsx` starts loading passkeys over REST while
  fate loads the viewer and their tasks. The panel stays hidden until
  there is a viewer. A failed passkey request can be retried on its own.
- fate keeps the live connections in memory. `src/fate/live.ts` sends each
  event through PostgreSQL `NOTIFY` first, so a change made in one process
  reaches the viewers in the others. The bus tracks each broadcast until
  it finishes. At shutdown it waits for the broadcasts in progress when
  it closes its subscription. A browser still needs to talk to the same
  process for its whole live connection: use sticky sessions behind a load
  balancer.
- The login screens can open without downloading fate or the four
  signed-in pages. `LoginPage.tsx` starts loading that script while you
  wait for an email code or a passkey. If the script is not cached, the
  first signed-in page needs one more request for JavaScript.
- `session.tsx` starts fetching the CSRF token together with
  `/api/v1/auth/me`, and `LoginLinkPage` when the login link opens. The
  first POST waits for that request, or sends a new one if it has already
  failed. If you leave before the first POST, the token goes unused.

## Good to know

- Everybody on a dugnad can change the tasks and the dugnad. Only the owner
  can delete it or remove others, and the owner can not leave.
- Deleting a passkey logs out all other devices. A live stream can stay
  open for up to 15 minutes, so `closeStreams()` in `src/fate/live.ts` tells
  all processes to close that user's streams. Devices still logged in can
  reconnect. Each process shares one abort controller across the user's
  live requests, including control POSTs. It drops the controller when it
  gets the close message or the last request ends.
- One person can invite 50 people a day, so the app can not be used to send
  spam.
- The access checks of a change run in its transaction, and lock the
  membership. A member who is removed at the same time as they get a task
  does not keep it.
- `.fate/client.generated.ts` is written by the fate Vite plugin, when Vite
  or Vitest starts. `pnpm run build` builds the client first for that
  reason. Run `pnpm run build:client` (or start Vite) once before `tsc`.
- A day (`happensOn`) is a `YYYY-MM-DD` string, not a `date` column: see
  `db/migrations/2_projects.sql`.

```bash
# Invites and task emails that used up their retries, and why. Login codes
# are sent at once, not as jobs, so the job table does not keep them.
bin/server manage jobs failed
```
