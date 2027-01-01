# Varde

Book a cabin in the mountains. This is the **SSR** example app: a public site
where search engines and slow phones should get complete pages.

## What it shows

| What                                                       | Where                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| SSR with hydration, CSP nonces, redirects and 404s         | `src/entry-server.tsx`, `src/entry-client.tsx`              |
| Route loaders that run on the server and in the browser    | `src/frontend/fetch.ts`, `src/frontend/pages`               |
| Titles and meta tags, `sitemap.xml`, `robots.txt`          | `src/frontend/components/Seo.tsx`, `src/api/index.ts`       |
| Search, filters and pages in the URL, as a plain form      | `src/frontend/search.ts`, `src/api/cabins.ts`               |
| No double bookings, with an exclusion constraint           | `db/migrations/2_cabins.sql`, `src/api/bookings.ts`         |
| Booking dates with `@devmoods/ui/format`                   | `src/shared/dates.ts`                                       |
| Live calendar with server-sent events                      | `src/frontend/pages/CabinPage.tsx`                          |
| Login with password, magic link, code and Google           | `src/api/auth.ts`, `src/frontend/auth`                      |
| Membership with Stripe Checkout and webhooks               | `src/api/membership.ts`, `src/api/stripe.ts`                |
| Jobs (Faktory) for email and Slack                         | `src/api/jobs.ts`, `src/worker.ts`                          |
| Rate limits, caching, health checks                        | `src/api/users.ts`, `src/api/cabins.ts`, `src/api/index.ts` |
| Management commands                                        | `src/manage.ts`                                             |
| Admin with `@devmoods/postgres-admin`                      | `/superadmin`                                               |
| OpenAPI, and types generated from it and from the database | `openapi.json`, `src/types`                                 |

## Run it

You need PostgreSQL, Redis and [Faktory](https://contribsys.com/faktory/).

```bash
pnpm install && pnpm run build # in the repo root, once
cd examples/cabins

createdb express_extras_cabins
cp .env.example .env
bin/server manage migrate up
bin/server manage seed

# The app, on http://localhost:4000
bin/server index --watch

# The job worker, in another terminal
bin/server worker
```

Log in as `ola@example.com` or `admin@example.com` (the admin sees
`/superadmin`), with the password `password`.

The worker saves emails as text files in `.cache/emails`. To read the newest
one:

```bash
cat "$(ls .cache/emails/*.txt | tail -1)"
```

To send them to [Mailpit](https://mailpit.axllent.org) on port 1025, leave
`EMAIL_DIR` in `.env` empty.

Without Stripe keys in `.env` there are no plans on the membership page. To try
it, add your test keys and make a recurring price with a lookup key.

## Good to know

Local management commands read the Sentry settings from
`@devmoods/express-extras/config` without loading the Sentry SDK.
In production, `bin/server` loads `instrument-server.js` before it runs
the server, worker or command. The server loads Sentry at shutdown if
it has not already loaded it.

The fonts come from npm (`@fontsource-variable/figtree` and
`@fontsource/young-serif`), and the app serves them with its own CSS. The
first paint does not wait for another host. `src/frontend/Root.tsx` imports
them.

Search counts and pages the same set of cabins in one query. With both
check-in and check-out dates, the count and the page share one availability
check. A page past the last match still gives the total.

When you sort by price or altitude, the search calculates ratings only for
the cabins on the page (up to nine). The default sort ranks all matching
cabins by rating before it picks the page.

When you sort the results in the browser, React can reuse a cabin card
even if it moves. The card updates if the search returns a new rating
or if the dates or guest count in the link change.

Migration 3 adds `rating` to the index on `reviews.cabin_id`. PostgreSQL can
then calculate the average and count without reading the table pages marked
all-visible. It may still read pages with recent reviews. The index can take
more space, and writes to `reviews` wait while the index builds.

The cabin page loads details, booked dates and reviews in parallel. Only
the details request calculates the average rating and review count.

The calendar and guest book each check that the cabin is published and
read their list in one database round trip. PostgreSQL builds the list as
JSON. It also plans the list query for a missing or hidden cabin, which
still gives a 404.

The guest book shows the newest 50 reviews for the cabin. Migration 4 adds
an index on `(cabin_id, created_at DESC, id)` so PostgreSQL can stop after
50 reviews, even when several have the same timestamp. The index takes
extra space and adds work to review inserts. Writes to `reviews` wait
while it builds.

The calendar request returns the dates of confirmed stays with at least
one night left. It checks for overlap from today in Oslo onward. PostgreSQL
can use the index that prevents double bookings to skip stays that end
today or earlier.

Changing the guest count reuses the calendar while the selected dates,
bookings and local day stay the same. The calendar checks the dates again
when a live update brings in a new list of bookings.

After you book or cancel, the booking page shows the booking from the
answer to `POST` or `DELETE`, and does not ask the API for it again
(`src/frontend/savedBooking.ts`). Later visits and reloads ask the API.

The booking list checks every stay against the same Oslo date per request.
Pages and emails show ranges like `30 Sep – 2 Oct 2026`. If the formatter
cannot read either date, the range is blank.

Migration 5 indexes confirmed bookings by check-in date. For
`send-reminders`, PostgreSQL can look up tomorrow's arrivals and check
which still need a reminder. The index takes space and adds work when a
stay is booked or cancelled. Writes to `bookings` wait while it builds.

When Cabins looks up a user for a session, PostgreSQL returns a flag for
email verification and just the status from the Stripe subscription.
The query leaves out the last login time, IP address and user agent.

```bash
# Email the guests that arrive tomorrow. Run it from cron, some times a day.
bin/server manage send-reminders

bin/server manage make-superuser ola@example.com

# Show all API routes
bin/server manage routes

# After changes in the API or the database
pnpm run generate-types

# The tests render the built pages, so build first
createdb express_extras_cabins_test
pnpm run build && pnpm run test --run
```
