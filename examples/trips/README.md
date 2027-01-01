# Sekk

Plan trips together, also without coverage. This is the **offline-first**
example app: the trip is on the device, all edits are local, and
`@devmoods/sync-engine` gets them to the others.

A trip has a packing list, a plan, shared expenses and the people who come
along. Install it on your phone, turn on flight mode, and everything but
logging in and inviting others works.

## What it shows

| What                                                         | Where                                                |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| The sync engine: a trip is a space, with four entities       | `src/api/sync.ts`, `db/migrations`                   |
| Access per trip, and trips that are made offline             | `authorize` in `src/api/sync.ts`                     |
| Writing from the server, so devices hear of it               | `unassign` in `src/api/trips.ts`, `src/api/seed.ts`  |
| What is **not** synced: members and invites                  | `src/api/trips.ts`                                   |
| The sync client with CSRF, lost logins and refused edits     | `src/frontend/sync.ts`, `src/frontend/App.tsx`       |
| `useRows` and `useSyncStatus`                                | `src/frontend/pages`                                 |
| Reusing unchanged packing list rows with the React Compiler  | `src/frontend/pages/PackingPage.tsx`                 |
| Reusing unchanged days when a shared plan changes            | `src/frontend/pages/PlanPage.tsx`                    |
| Reusing expense rows after a read from IndexedDB             | `src/frontend/pages/ExpensesPage.tsx`                |
| Reusing date formatters for plans, expenses and trip dates   | `src/shared/days.ts`                                 |
| Keeping trips in IndexedDB, moved over from localStorage     | `src/frontend/sync.ts`                               |
| Reading only the open trip from IndexedDB when offline       | `src/frontend/pages/TripLayout.tsx`                  |
| Updating the badge alone when only the sync status changes   | `src/frontend/pages/TripLayout.tsx`                  |
| Checking one trip for deletion on a sync update              | `src/frontend/trips.ts`                              |
| Reusing the contour lines when returning to the trip list    | `src/frontend/components/Contours.tsx`               |
| Sending only the changed fields, so edits are merged         | `src/shared/pickChanged.ts`                          |
| Opening the app offline, with a small service worker         | `service-worker.js`, `vite.config.ts`                |
| Staying logged in offline, and changing user on a device     | `src/frontend/session.ts`, `src/frontend/account.ts` |
| Login with only an email                                     | `src/api/auth.ts`                                    |
| Where a user is logged in, and logging out other devices     | `src/api/sessions.ts`, `Devices.tsx`                 |
| Changing email, with a code to the old and the new address   | `src/api/auth.ts`, `ChangeEmailForm.tsx`             |
| Jobs in PostgreSQL, with the worker in the same process      | `src/api/setup.ts`, `db/migrations/4_jobs.sql`       |
| A client-only app (no SSR) that the API serves in production | `src/api/index.ts`                                   |
| Tests with the real sync client, offline and online          | `src/__tests__/offline.test.ts`                      |

## Run it

You need PostgreSQL and Redis.

```bash
pnpm install && pnpm run build # in the repo root, once
cd examples/trips

createdb express_extras_trips
cp .env.example .env
bin/server manage migrate up
bin/server manage seed

# The API and the client, on http://localhost:5174
pnpm run start
```

Log in as `ola@example.com` or `kari@example.com` to see the demo trip. Any
other email makes a new account. Open a second browser to see them sync.

When you open the email form, a login link, an invitation or the **People** tab
online, the app asks for a CSRF token if it needs one. This can save a round
trip after the click on **Send code**, **Log in**, **Join the trip** or **Make a
link**. If you leave without clicking, the request can go unused.
The app only uses the login link when you click **Log in**.

After a login on a device with no trips, the app asks for the user and the trips
at the same time. If there are trips on the device, it sends their changes
first, and then asks for the list. Trips of another user are removed from the
device and not sent.

The login code comes by email. Emails are saved as text files in
`.cache/emails`. To read the newest one:

```bash
cat "$(ls .cache/emails/*.txt | tail -1)"
```

To send them to [Mailpit](https://mailpit.axllent.org) on port 1025, leave
`EMAIL_DIR` in `.env` empty.

### Offline

When the service worker installs, it can reuse files from the browser's
HTTP cache under `/assets/`. Vite gives them new names when they change.
The worker always reloads `index.html`, the manifest and the icons because
their names stay the same.

The trip list reads all saved trips. Each card follows its own trip.
When the device goes offline, the sync client sends one notification per
trip. For N trips the list subscription makes N deletion checks if no trip
appears or disappears and there are no sync errors. After a sync error the
next notification also checks the whole list so a failed read can run again.

The trip cards and the trip header share up to 128 drawings in memory.
Each entry holds a hash of the trip ID and seven SVG paths. A new drawing
replaces the oldest one when the cache is full. On longer lists, going
back can mean drawing almost every hill again.

There is no service worker in development, so you can only lose the network
after the page has loaded. To open the app offline, run the built one:

```bash
pnpm run build
PUBLIC_URL=http://localhost:4001 bin/server index
```

Open http://localhost:4001, log in, and set the network to "Offline" in the
developer tools.

## Good to know

- Everybody on a trip can edit all of it, also delete it. The engine checks
  access per space, not per row.
- The server decides who is on a trip, so that needs the network.
- When a member leaves or is removed, the server revokes all invitations to
  that trip. The index on `trip_invites.trip_id` also helps PostgreSQL find
  invitations to delete when `manage prune` deletes old trips. Writes to
  `trip_invites` wait while migration 5 builds the index.
- `manage prune` deletes sync operation IDs older than 90 days across all
  trips. Migration 6 indexes `sync_engine_operations.created_at` so PostgreSQL
  can find them by age. Writes to that table wait while the index builds.
  Each new operation ID also gets an index entry.
- `crypto.randomUUID()` needs HTTPS or localhost. To try it on a phone, use
  something like `tailscale serve`.

```bash
# Really delete rows that were deleted 90 days ago, and what else is too old
# to be needed. Run it from cron.
bin/server manage prune

# Emails that used up their retries, and why. They are login codes, which stop
# working soon, so do not retry old ones: send a new code instead.
bin/server manage jobs failed

# After changes in the database
pnpm run generate-types

# The tests check the built client too, so build first
createdb express_extras_trips_test
pnpm run build && pnpm run test --run
```
