# @devmoods/postgres-admin

An admin UI for the database: list, search, add, change and delete rows in
every table in every schema. It is a router for an `@devmoods/express-extras`
app.

```ts
import { before, createPostgres } from '@devmoods/express-extras';
import { admin } from '@devmoods/postgres-admin';

// `app` is your impress() app, and `auth` your auth provider, like
// EmailAndPasswordAuthProvider (see docs/auth.md in the repo).
const postgres = createPostgres();

app.use(before({ csrf: true, auth }));
app.use(
  '/superadmin',
  auth.protect((user) => user.isSuperuser),
  admin({ postgres, basename: '/superadmin' }),
);
```

## Only for superusers

The admin has no auth of its own, and no list of tables it may not show. Who
gets in can read and change all data, also password hashes, sessions and
tokens. So:

- Put your auth middleware in front of it, where you mount it, and let only
  superusers in.
- Keep CSRF on in `before()`. The page sends the token in `X-CSRF-Token`.

## Options

- `postgres`: the `createPostgres()` of your app. Required. The admin does not
  end it.
- `basename`: the path you mount it on. The default is `/admin`. It must be
  the same as the path in `app.use()`, as the page uses it for the API and its
  assets.
- `indexHtml`: the page template. The default is the one in the package.
  A template of your own needs `<meta name="x-database" content="{{ database }}" />`
  in `<head>` to load the rows of a table early, see
  [Opening a table](#opening-a-table).
- `uiOptions.title`: the page title. The default is `Posterboi`.

## Form fields

The browser loads the form code the first time you add a filter, open the
table display settings, or insert or edit a row. If the download fails, use
**Try again** to reload the page.

The field of a column fits its type:

| Column                                                | Field                                              |
| ----------------------------------------------------- | -------------------------------------------------- |
| `date`                                                | A date picker                                      |
| `timestamptz`                                         | A date and a time, in the time zone of the browser |
| `timestamp`                                           | A date and a time, with no time zone               |
| `json`, `jsonb`                                       | A big text box that only takes valid JSON          |
| An enum, or text with `check (status in ('a', 'b'))`  | A list of the choices                              |
| An array of an enum                                   | A checkbox for each choice                         |
| `text`, and `varchar` with no length or more than 255 | A text box that grows with the text                |
| The same, with a unique index                         | A text field with one line                         |
| A foreign key                                         | A search in the other table                        |

- The choices of a `check` are read when it is only a list of two or more
  texts. A check like `status in ('a', 'b') or status is null` gives a text
  field. So does a list with an empty text in it, and a check on a domain.
  The admin reads each table's `CHECK` expressions once per schema load.
  It uses the choices for the form and to decide if a field can be empty text.
- For each schema load, the admin checks each table's indexes at most once
  to find the columns in unique indexes. It uses these columns to choose text
  fields and decide if an empty field means `NULL`.
- A date that the picker can not show, like `infinity` or a year before 100,
  is edited as text.
- When you edit a row, the form sends only the fields you changed. If you
  changed none, nothing is saved.
- When saving an edit, the admin locks the row and reads only the
  `updated_at` and `modified_time` values it needs to compare with the
  request. The update returns the full row.
- An empty field is `NULL`. But text you clear in a row is saved as empty text,
  if the column is `NOT NULL` or has no unique index. A text that is `NULL`
  stays `NULL` until you write something. In a new row, an empty field gets the
  default of the column, or `NULL`.
- When you change a list of texts, a `NULL` in it is saved as empty text.

## Foreign keys

Each `GET /api/tables` reads the schema afresh. The admin groups the foreign
keys of each table by column once for the form and the row list.

The field of a foreign key shows the label of the row it points to. Click it
to search in the other table.

- The label is the first text column named `name`, `title`, `slug` or `email`,
  or else the primary key. Change it under "Record label" in the settings of
  the other table, like `{{ first_name }} {{ last_name }}`. It is saved in the
  browser.
- The search looks in the columns of the label. Each word must be in one of
  them, or be the start of the key.
- It gives at most 50 rows. Exact matches come first: a column is the same as
  the search text, or each word is the same as a column.
- When the column can be `NULL`, the X in the field sets it to `NULL`.
- A row with an empty text as its key is not in the list, so it can not be
  picked.
- A search reads the whole table, so it can be slow in a table with millions
  of rows.

## Filters

"Add filter" above the row list shows only the rows that match, like `status`
is `cancelled`. With more than one filter, a row must match all of them. The
filters are in the URL, so you can send the link to others. The search text,
the page and the order are not.

The row list searches when `search.length >= 3`. Shorter text shares the
cached rows and count with an empty search for the same filters. Typing
still takes you back to page 1.

For a new search or filter, the browser can ask for the rows and the
count at the same time. It shows the rows even if the count is slow or
fails. If the count fails before the rows arrive, the list can ask for
it again. If you leave the page or the rows fail to load, the count can
go unused.

The browser saves the search for each table. A search with filters leaves
the saved search alone. When only the saved search changes, the table
reuses the rows on screen. The sidebar checks each table's display name
and reuses the links.

The row list keeps its column settings on first render and when only the
row count changes. This lets it skip rendering unchanged rows again.
The list passes the URL query string to each row for its Edit link. It can
reuse the rows when only the editor path changes.

| Column                                               | Filters                                                         |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| Text, `uuid`, and types not in this table            | is, is not, contains                                            |
| A number                                             | is, is not, is less than, is at most, is more than, is at least |
| `date`                                               | is, is not, is before, is from                                  |
| `timestamp`, `timestamptz`                           | is before, is from                                              |
| A foreign key, a `boolean`, or a column with choices | is, is not                                                      |
| `json`, `jsonb`, or an array                         | contains                                                        |
| Any column that can be `NULL`                        | is NULL, is not NULL, and those above                           |

- "is not" also gives the rows with `NULL`.
- "is from" has the day or time itself in it, and "is before" has not. So July
  is from `2026-07-01` and before `2026-08-01`.
- "contains" looks in the value as text, and does not care about upper and
  lower case.
- The filters are for the columns of the table, not those of the tables it
  points to. To find the bookings of a user, filter on `user_id`: its field
  searches in the users.
- With a filter or a search, the matching rows are counted. The count stops at
  10 000 rows, shown as `10000+ rows`. It can be slow in a big table when few
  rows match and no index fits.

In the URL a filter is `column:operator:value`, like
`?filter=status:is:cancelled&filter=cancelled_at:not-null`. The operators are
`is`, `not`, `contains`, `lt`, `lte`, `gt`, `gte`, `null` and `not-null`. A
time for a `timestamptz` with no offset is read in the time zone of the
database session.

## Rows that point to a row

When you edit a row, the top of the form lists the rows in other tables that
point to it, like `bookings 30 rows in user_id`. The link opens the list with
only those rows. The filter is in the URL, so you can send the link to others.

- It also says what a delete of the row does with them: they are deleted too,
  they stop the delete, or the column is set to `NULL` or its default. It does
  not say what a delete of those rows does in turn.
- A count stops at 10 000 rows, shown as `10000+ rows`.
- In a table the planner thinks has 10 000 rows or more, a column is only
  counted when it is first in an index. If not, it says `not counted`, and the
  link can be slow too. An index with a `where` does not count.
- A foreign key of more than one column is not listed.

If the schema shows a single-column foreign key to this table, the editor
requests the list while it loads the row. The form can open before the list
arrives. If the row fails to load, the request for the list can go unused.

## Opening a table

When you open or reload the page of a table, the browser asks for the list of
tables and for the rows at the same time. Both use the columns as they are
then, also after a migration. The rows are for the limit and sorting that the
browser has saved for the table, and the saved page and search if the URL has
no filters. These settings are saved per database, so the page has the name of
the database.

If the list of tables takes more than a second longer than the rows, the
browser asks for the rows once more when it shows them.

## Row counts

The table list counts the rows in tables the planner thinks have fewer than
10 000 rows, in one query. Bigger tables get the planner's estimate
(`pg_class.reltuples`), shown as `~120000 rows`. The estimate is as fresh as
the last `ANALYZE`. A table that was never analyzed has no estimate, so it is
counted, also when it is big. A partitioned table gets the sum of the
estimates of its partitions, as autovacuum does not analyze the parent.

## Limits

- Tables with a primary key of more than one column can be listed, but not
  opened, changed or deleted.
- For each single-column foreign key, the row list joins the table it points
  to and gets all its columns. The search and the filters do not look in them.
- Rows with the same value in the sorted column are in the order of the
  primary key. Without a primary key of one column they have no fixed order,
  so a row can be on two pages and another on none.
- An index on only the sorted column helps less when many rows have the same
  value, as Postgres must also sort those by primary key. An index on both,
  like `(status, id)`, avoids that. For the other direction it must be
  `(status DESC, id)`.
- Sorted by its own columns, a table is joined only for the rows on the page.
  Sorted by a column of a table it points to, like `user__email`, all rows that
  match are joined with that table first, and then sorted. That can be slow in
  a big table. The other tables are still joined only for the rows on the page.
- A page far into a big table reads all the rows before it, so it is slower
  than the first page.
- A unique index on an expression, like `unique (lower(email))`, is not seen.
  Text you clear in that column is saved as empty text, also when the column
  can be `NULL`. So when you clear it in a second row, the save fails.
- On save, a column named `updated_at` or `modified_time` is set to the time
  now, unless you changed its value in the form.

## Upgrading

### After 0.28.0

- The page asks for the rows of a table together with the list of tables. With
  an `indexHtml` of your own, add
  `<meta name="x-database" content="{{ database }}" />` in `<head>` to get
  this. Without it, the page works as before.
- `GET /api/tables/:table` takes `?schema=fresh`, to use the columns as they
  are now.
- With `?order=`, `GET /api/tables/:table` sorts rows with the same value by
  primary key, if that is one column. Before, they had no fixed order.

### After 0.27.0

- `GET /api/tables/:table` takes `?filter=`, like `status:is:cancelled`, one or
  more times. `GET /api/counts/:table` gives how many rows match the same
  `?filter=` and `?search=`.
- `GET /api/tables/:table/suggestions/:column` gives at most 50 rows, not 500,
  and only `:column` and the columns in `?columns=`. Before, it gave all
  columns. `?search=` searches in them, and `?value=` gives the row with that
  key.
- The default record label is the name of the row, not the primary key. A
  label saved in the browser that is only the primary key is changed once.
- The API gives `date`, `timestamp` and `timestamptz` as ISO text from
  Postgres. Before, a `date` or `timestamp` moved with the time zone of the
  server: `2027-01-01` was `2026-12-31T23:00:00.000Z` in Europe/Oslo, and the
  form saved it one day back. A `timestamptz` now has microseconds and the
  offset of the database session, not always `Z`.
- `GET /api/tables/:table/:pk?values=form` gives the values as the form edits
  them, so `jsonb` is text.
- The form saves only the fields that changed.
- `postgres` is required. Before, the admin made a pool of its own when it
  was not given, and never ended it. Pass the `createPostgres()` of your app.
- The page and its assets are found next to the package code, not in
  `node_modules/@devmoods/postgres-admin` under the working directory.
- A reload on a nested URL, like `/admin/public.users/edit/1`, works. A
  custom `indexHtml` needs `<base href="{{ base_href }}" />` first in
  `<head>` for this.
- `GET /api/tables` has `estimatedRowCounts`: the keys in `rowCounts` that are
  estimates.
- The search matches `%` and `_` as text.
- React and the other packages of the web app are no longer dependencies, as
  they are built into `dist/client`.
- Hashed client assets from the Vite manifest are sent with
  `Cache-Control: public, max-age=31536000, immutable` unless the response sets
  a cookie or already has `Cache-Control`. Unhashed files get
  `public, max-age=0`, and errors before headers are sent reset `Cache-Control`
  to `public, max-age=0` unless the app set it.
