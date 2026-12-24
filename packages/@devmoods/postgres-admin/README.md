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
- `actions`: your own buttons on the rows of a table. See
  [Your own actions](#your-own-actions).
- `indexHtml`: the page template. The default is the one in the package.
- `uiOptions.title`: the page title. The default is `Posterboi`.

## Your own actions

To cancel a booking can be more than to change its `status`: the guest should
also get an email. With `actions`, the rows of a table get a button that runs
a function of your app on the server:

```ts
app.use(
  '/superadmin',
  auth.protect((user) => user.isSuperuser),
  admin({
    postgres,
    basename: '/superadmin',
    actions: {
      'public.bookings': [
        { name: 'Cancel booking', run: (id) => cancelBooking(id) },
      ],
    },
  }),
);
```

- The button is in the row list, and must be clicked twice: it asks "Cancel
  booking, sure?" first.
- `run` gets the primary key of the row, as text. Read the row in `run`, as it
  can be changed after the user saw it.
- The row was there just before `run`. All the rest is for `run` to check, like
  if the booking is cancelled already. The button is on every row, and two
  users can click at the same time.
- Throw a 4xx error to tell the user why it did not work, like
  `throw Conflict('Already cancelled')`. Other errors go to your
  `errorHandler()`, and the user only sees that it failed.
- `run` is not in a transaction. Use `postgres.transaction()` if you need one.
- The page waits for `run`. Start a job if it takes long.
- With `auth` in `before()`, `auth.useCurrentUser()` in `run` is the user that
  clicked.
- The table must have a primary key of one column. If not, or if there is no
  such table, an error is logged each time the page reads the tables, and the
  rest of the admin works.

## Form fields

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
- A date that the picker can not show, like `infinity` or a year before 100,
  is edited as text.
- When you edit a row, only the fields you changed are saved. If you changed
  none, nothing is saved.
- An empty field is `NULL`. But text you clear in a row is saved as empty text,
  if the column is `NOT NULL` or has no unique index. A text that is `NULL`
  stays `NULL` until you write something. In a new row, an empty field gets the
  default of the column, or `NULL`.
- When you change a list of texts, a `NULL` in it is saved as empty text.

## Foreign keys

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
- A search reads the whole table, so it can be slow in a table with millions
  of rows.

## Filters

"Add filter" above the row list shows only the rows that match, like `status`
is `cancelled`. With more than one filter, a row must match all of them. The
filters are in the URL, so you can send the link to others. The search text,
the page and the order are not.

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
- The row list joins each foreign key table and gets all its columns. The search
  and the filters do not look in them.
- A unique index on an expression, like `unique (lower(email))`, is not seen.
  Text you clear in that column is saved as empty text, also when the column
  can be `NULL`. So when you clear it in a second row, the save fails.
- On save, a column named `updated_at` or `modified_time` is set to the time
  now, unless you changed its value in the form.

## Upgrading

### After 0.27.0

- `actions` adds your own buttons to the rows of a table.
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
