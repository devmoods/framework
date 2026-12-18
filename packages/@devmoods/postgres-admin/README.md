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
- `uiOptions.title`: the page title. The default is `Posterboi`.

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
- The row list joins each foreign key table and gets all its columns.
- The foreign key picker shows the first 500 rows of the other table.
- On save, a column named `updated_at` or `modified_time` is set to the time
  now, unless you changed its value in the form.

## Upgrading

### After 0.27.0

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
