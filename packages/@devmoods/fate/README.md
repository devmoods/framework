# @devmoods/fate

[fate](https://fate.technology) on `@devmoods/postgres` and express-extras:

- `createPostgresSources()`: a fate source for plain SQL tables, with paging,
  relations, counts and an access rule on every read.
- `createSharedLiveBus()`: fate's live bus, shared between processes, and
  sent after the transaction commits.

fate ships sources for Prisma and Drizzle only. Without this package, an app
on `@devmoods/postgres` writes the same 700 lines again.

```sh
pnpm add @devmoods/fate @nkzw/fate @devmoods/postgres
```

`@nkzw/fate` and `@devmoods/postgres` are peer dependencies. fate has a
release most days, and its source types can change in a minor version, so the
peer range takes patch versions only (`~3.3.0`). This package is tested with
the version in its `devDependencies`.

## Sources

One entry per data view. The key is the table, unless `table` says
otherwise.

```ts
import { createPostgresSources } from '@devmoods/fate';
import { sql } from '@devmoods/postgres';
import { createFateServer } from '@nkzw/fate/server';

const myProjects = (ctx: Context) =>
  sql`SELECT project_id FROM project_members WHERE user_id = ${ctx.user?.id ?? null}`;

const sources = createPostgresSources<Context>({
  postgres,
  tables: {
    tasks: {
      view: taskDataView,
      columns: { projectId: 'project_id', assigneeId: 'assignee_id' },
      relations: {
        assignee: { kind: 'one', localKey: 'assigneeId' },
        comments: { kind: 'many', foreignKey: 'taskId' },
      },
      scope: (ctx) => sql`t.project_id IN (${myProjects(ctx)})`,
    },
    comments: {
      view: commentDataView,
      columns: { taskId: 'task_id', authorId: 'author_id' },
      relations: { author: { kind: 'one', localKey: 'authorId' } },
      scope: (ctx) => sql`
        t.task_id IN (SELECT id FROM tasks WHERE project_id IN (${myProjects(ctx)}))
      `,
    },
    users: { view: userDataView, scope: (ctx) => sql`...` },
  },
});

export const fate = createFateServer({ roots: Root, sources /* ... */ });
```

A table takes:

- `view`: the fate data view. Two views of one table, like `User` and the
  viewer, are two entries with the same `table`.
- `table`: the table, like `tasks` or `app.tasks`. Defaults to the key.
- `columns`: the column of a field, when it is not the field name. Keys of
  relations, like `taskId`, and fields a memo reads are columns too.
- `relations`: every field of the view that is a data view. The keys are
  field names, not columns.
  - `{ kind: 'one', localKey, foreignKey? }`: `localKey` is the field of the
    row, like `assigneeId`. `foreignKey` defaults to `id`.
  - `{ kind: 'many', foreignKey, localKey?, orderBy?, where? }`: `foreignKey`
    is the field of the child that points to the row. `orderBy` defaults to
    the one given to `list()` in the view. fate keeps that order where it
    does not export it, so if a new version of fate moves it, this throws
    and asks for an `orderBy`. `where` is a filter, with the child table as
    `t`.
- `scope(ctx)`: the rows the viewer may read, with the table as `t`. It is in
  every read of the table: by id, lists, relations, counts, and the reads fate
  does for live views. A row out of scope is not found, also not as a
  relation. It must be given, so it is not forgotten: `scope: null` is a
  table everybody may read in full.
- `isId(id)`: which ids can be ids of the table. Other ids, from the client,
  find nothing, without a query. Defaults to uuids, so a bad id does not make
  Postgres throw and abort the transaction. Give it for other id types, like
  `(id) => /^\d+$/.test(id)`.

`mapError(error)` gets every error of a read. fate sends errors that are not a
`FateRequestError` as "Internal server error", and does not log them unless
`createFateServer()` has an `onError`. Log them here, or map them.

### How it reads

- It reads the selected columns, and `id`. Memo fields read the fields in
  their `select`, and fields of `authorize.select` are read too, but not
  sent. A memo that selects a field in a relation, like
  `{ author: { name: true } }`, reads the relation, with its scope.
- Each relation is one query per level, not one per row. A list relation with
  `first` or `last` reads at most one more row per parent than the page, with
  `JOIN LATERAL ... LIMIT` (or `LIMIT` for one parent). So does a list with
  only `after` or `before`, or any list when `createFateServer()` has a
  `maxPageSize`: fate gives it a page of 20, or `maxPageSize` if that is
  smaller. Other lists are read in full.
- Add an index on the foreign key and the order of a paged list relation, like
  `(task_id, created_at, id)`. Postgres can then stop after the page. Without
  an index on the foreign key, it can scan the whole child table once per
  parent.
- `count('comments', { where })` in a memo is one grouped query, with the
  scope of the child. `where` is an object of fields and values (`null` is
  `IS NULL`), or `sql`. Only one count per relation in a view: fate keeps one
  `_count.comments`.
- In a transaction it runs the queries one by one, since a transaction has
  one connection.
- Outside a transaction it starts the relations of a level together. It also
  starts the counts for a view together if the pool has enough idle
  connections after allowing for waiting queries. Otherwise it reads the
  counts one by one. When counts run together it waits for them all and
  reports the first count error in selection order.

### Paging

Lists page with keysets on the order of the list, both ways. fate adds `id`
as the last key, so the order is stable. The cursor is the id of a row, as fate
wants it, so:

- The row of the cursor must still be there, and in scope. If not, the read
  fails with "The list has changed. Load the page again."
- The columns of the order must not be null.
- A cursor in a nested list is for "show more" on one parent, like the tasks
  of one project.

When you call `resolveSourceConnection()` yourself, `extra.where` (an `sql`
statement, with the table as `t`) filters the list more.

## Shared live bus

fate's live bus is in memory. With more than one process, a change in one
process does not reach the live views connected to another one. This bus
sends each event through an event stream backend from express-extras, and
each process gives it to its own fate bus.

```ts
import { PostgresEventStreamBackend } from '@devmoods/express-extras';
import { createSharedLiveBus } from '@devmoods/fate';

export const live = createSharedLiveBus(
  new PostgresEventStreamBackend(postgres, { namespace: 'myapp' }),
  { afterCommit: (send) => postgres.onCommit(send), logger: getLogger() },
);

const app = impress({
  resources: [resources.postgres(postgres), live.resource],
});

export const fate = createFateServer({ live: live.bus /* ... */ });

await postgres.transaction(async () => {
  await postgres.query(sql`UPDATE tasks SET status = 'done' WHERE id = ${id}`);
  live.bus.update('Task', id, { changed: ['status'] });
});
```

- `afterCommit` must be given. With `postgres.onCommit()`, events are sent
  after the transaction commits, and dropped when it is rolled back. A live
  view never shows a change that was not saved. `(send) => send()` sends at
  once, for apps without transactions. Do not use it with Postgres: a
  `NOTIFY` in a transaction would be a second query at the same time.
- A process sends its events one at a time, in the order they are made. The
  commit does not wait for them, so a slow publish does not slow down the
  transactions.
- `live.resource` subscribes at start. At shutdown it stops listening before
  the server drains, and waits in `stop()` for the events that are being
  sent, also from requests that commit while the server drains. List it after
  the Postgres resource, as above: resources stop in reverse order. After
  `stopTimeoutMs` (5000) the app shuts down without the events. `stop()`
  also stops listening, since a failed start only calls `stop()`. When the
  subscription is lost, it subscribes again after `retryDelayMs` (1000).
  Events sent while it is down are lost: live views show the old data until
  the next change. The bus keeps no events, so when a client connects its
  stream again, fate reads its live views again (`recoverOnReconnect`).
- It works with `live: { bus: live.bus, authorize }` in `createFateServer()`.
  A list whose broadcasts (`live.bus.connection('Project.tasks')`, with no
  args) the policy refuses gets only its own events.
- A message it can not read is logged and dropped. A publish that fails, or
  an error in fate or a live view when an event comes in, is logged, not
  thrown: the data is saved, so the change shows at the next event. `logger`
  defaults to `console`.
- Postgres `NOTIFY` takes less than 8000 bytes. Send ids and changed fields,
  not whole rows in `data`.
- `live.flush()` resolves when the events sent so far are published. Handy in
  tests.
- `channel` defaults to `fate`. Give apps that share a backend their own
  namespace or channel.
