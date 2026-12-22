import {
  joinStatements,
  sql,
  type Postgres,
  type SqlStatement,
} from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';
import {
  createFateServer,
  dataView,
  list,
  type DataViewOrderBy,
} from '@nkzw/fate/server';
import * as fc from 'fast-check';

import {
  createServer,
  createTestPostgres,
  seed,
  tables,
  type Context,
} from './utils.js';

import { createPostgresSources } from '../source.js';

const postgres = createTestPostgres();
const isolate = testIsolation(postgres);

afterAll(() => postgres.end());

type SortField = 'status' | 'title' | 'createdAt';
type SortDirection = 'asc' | 'desc';

interface SortSpec {
  field: SortField;
  direction: SortDirection;
}

const COLUMN_MAP: Record<SortField, string> = {
  status: 'status',
  title: 'title',
  createdAt: 'created_at',
};

const sortOrderArb: fc.Arbitrary<SortSpec[]> = fc
  .uniqueArray(fc.constantFrom<SortField>('status', 'title', 'createdAt'), {
    minLength: 1,
    maxLength: 3,
  })
  .chain((fields) =>
    fc.tuple(
      ...fields.map((field) =>
        fc
          .constantFrom<SortDirection>('asc', 'desc')
          .map((direction) => ({ field, direction })),
      ),
    ),
  );

// Small value domains intentionally produce frequent duplicate sort keys
// so ties must be broken deterministically by `id`.
const taskRowArb = fc.record({
  status: fc.constantFrom('todo', 'doing', 'done'),
  title: fc.constantFrom('Alpha', 'Beta', 'Gamma'),
  createdAt: fc.constantFrom(
    '2025-01-01T00:00:00.000001Z',
    '2025-01-01T00:00:00.000002Z',
    '2025-01-01T00:00:01.000000Z',
  ),
});

function toDataViewOrderBy(order: SortSpec[]): DataViewOrderBy {
  return order.map(({ field, direction }) => ({ [field]: direction }));
}

function sqlOrderBy(order: SortSpec[]): SqlStatement {
  const parts = [
    ...order.map(
      ({ field, direction }) =>
        sql`t.${sql.identifier(COLUMN_MAP[field])} ${sql.raw(direction === 'desc' ? 'DESC' : 'ASC')}`,
    ),
    sql`t.id ASC`,
  ];
  return joinStatements(parts, ', ');
}

function createOrderTestServer(order: SortSpec[], projectId: string) {
  /* oxlint-disable typescript/consistent-type-definitions */
  type PropTask = {
    id: string;
    title: string;
    status: string;
    createdAt: string;
  };
  type PropProject = {
    id: string;
    title: string;
    tasks: PropTask[];
  };
  /* oxlint-enable typescript/consistent-type-definitions */

  const propTaskView = dataView<PropTask>('PropTask')({
    id: true,
    title: true,
    status: true,
    createdAt: true,
  });

  const propProjectView = dataView<PropProject>('PropProject')({
    id: true,
    title: true,
    tasks: list(propTaskView, { orderBy: toDataViewOrderBy(order) }),
  });

  const sources = createPostgresSources<{ projectId: string }>({
    postgres,
    tables: {
      tasks: {
        view: propTaskView,
        columns: { projectId: 'project_id', createdAt: 'created_at' },
        scope: (ctx) => sql`t.project_id = ${ctx.projectId}`,
      },
      projects: {
        view: propProjectView,
        relations: {
          tasks: {
            kind: 'many',
            foreignKey: 'projectId',
            orderBy: toDataViewOrderBy(order),
          },
        },
        scope: (ctx) => sql`t.id = ${ctx.projectId}`,
      },
    },
  });

  const fate = createFateServer({
    context: () => ({ projectId }),
    live: false,
    roots: {
      tasks: list(propTaskView, { orderBy: toDataViewOrderBy(order) }),
      projects: list(propProjectView),
    },
    sources,
  });

  const call = async (operation: Record<string, unknown>) => {
    const response = await fate.handleRequest(
      new Request('http://localhost/fate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 4,
          operations: [{ select: [], ...operation, id: '1' }],
        }),
      }),
    );
    const body = (await response.json()) as {
      results: [
        { ok: true; data: any } | { ok: false; error: { message: string } },
      ];
    };
    const result = body.results[0];
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    return result.data;
  };

  return {
    listTasks: (args?: Record<string, unknown>) =>
      call({
        kind: 'list',
        name: 'tasks',
        select: ['id', 'title', 'status'],
        args,
      }),
    projectTasks: (args?: Record<string, unknown>) =>
      call({
        kind: 'byId',
        type: 'PropProject',
        ids: [projectId],
        select: ['tasks.id', 'tasks.title', 'tasks.status'],
        selectionArgs: args ? { tasks: args } : undefined,
      }).then((rows: any[]) => rows[0].tasks),
  };
}

describe('@devmoods/fate keyset pagination properties', () => {
  test(
    'root connection forward and backward pagination match full ORDER BY with ties',
    isolate.transaction(async () => {
      const { id: projectId } = await postgres.get<{ id: string }>(
        sql`INSERT INTO projects (title) VALUES ('Keyset') RETURNING id`,
      );

      await fc.assert(
        fc.property(
          fc.array(taskRowArb, { minLength: 0, maxLength: 14 }),
          sortOrderArb,
          fc.integer({ min: 1, max: 5 }),
          async (rows, order, pageSize) => {
            await postgres.query(
              sql`DELETE FROM tasks WHERE project_id = ${projectId}`,
            );

            if (rows.length > 0) {
              const values = joinStatements(
                rows.map(
                  (r) =>
                    sql`(${projectId}, ${r.title}, ${r.status}, ${r.createdAt}::timestamptz)`,
                ),
                ', ',
              );
              await postgres.query(sql`
                INSERT INTO tasks (project_id, title, status, created_at)
                VALUES ${values}
              `);
            }

            const expectedRows = await postgres.all<{ id: string }>(sql`
              SELECT t.id
              FROM tasks t
              WHERE t.project_id = ${projectId}
              ORDER BY ${sqlOrderBy(order)}
            `);
            const expectedIds = expectedRows.map((r) => r.id);

            const api = createOrderTestServer(order, projectId);

            // 1. Walk forward page-by-page
            const forwardIds: string[] = [];
            let after: string | undefined;

            for (let step = 0; step <= rows.length + 1; step++) {
              const page = await api.listTasks(
                after ? { first: pageSize, after } : { first: pageSize },
              );
              const pageIds: string[] = page.items.map(
                ({ node }: any) => node.id,
              );

              expect(pageIds.length).toBeLessThanOrEqual(pageSize);

              forwardIds.push(...pageIds);

              if (!page.pagination.hasNext) {
                break;
              }

              expect(page.pagination.nextCursor).toBeTypeOf('string');

              after = page.pagination.nextCursor;
            }

            expect(forwardIds).toEqual(expectedIds);

            // 2. Walk backward page-by-page
            const backwardPages: string[][] = [];
            let before: string | undefined;

            for (let step = 0; step <= rows.length + 1; step++) {
              const page = await api.listTasks(
                before ? { last: pageSize, before } : { last: pageSize },
              );
              const pageIds: string[] = page.items.map(
                ({ node }: any) => node.id,
              );

              expect(pageIds.length).toBeLessThanOrEqual(pageSize);

              backwardPages.unshift(pageIds);

              if (!page.pagination.hasPrevious) {
                break;
              }

              expect(page.pagination.previousCursor).toBeTypeOf('string');

              before = page.pagination.previousCursor;
            }

            expect(backwardPages.flat()).toEqual(expectedIds);
          },
        ),
        { numRuns: 25 },
      );
    }),
  );

  test(
    'nested many-relation forward and backward pagination match full ORDER BY with ties',
    isolate.transaction(async () => {
      const { id: projectId } = await postgres.get<{ id: string }>(
        sql`INSERT INTO projects (title) VALUES ('NestedKeyset') RETURNING id`,
      );

      await fc.assert(
        fc.property(
          fc.array(taskRowArb, { minLength: 0, maxLength: 12 }),
          sortOrderArb,
          fc.integer({ min: 1, max: 4 }),
          async (rows, order, pageSize) => {
            await postgres.query(
              sql`DELETE FROM tasks WHERE project_id = ${projectId}`,
            );

            if (rows.length > 0) {
              const values = joinStatements(
                rows.map(
                  (r) =>
                    sql`(${projectId}, ${r.title}, ${r.status}, ${r.createdAt}::timestamptz)`,
                ),
                ', ',
              );
              await postgres.query(sql`
                INSERT INTO tasks (project_id, title, status, created_at)
                VALUES ${values}
              `);
            }

            const expectedRows = await postgres.all<{ id: string }>(sql`
              SELECT t.id
              FROM tasks t
              WHERE t.project_id = ${projectId}
              ORDER BY ${sqlOrderBy(order)}
            `);
            const expectedIds = expectedRows.map((r) => r.id);

            const api = createOrderTestServer(order, projectId);

            // Forward walk on nested list relation
            const forwardIds: string[] = [];
            let after: string | undefined;

            for (let step = 0; step <= rows.length + 1; step++) {
              const page = await api.projectTasks(
                after ? { first: pageSize, after } : { first: pageSize },
              );
              const pageIds: string[] = page.items.map(
                ({ node }: any) => node.id,
              );

              expect(pageIds.length).toBeLessThanOrEqual(pageSize);

              forwardIds.push(...pageIds);
              if (!page.pagination.hasNext) {
                break;
              }
              after = page.pagination.nextCursor;
            }

            expect(forwardIds).toEqual(expectedIds);

            // Backward walk on nested list relation
            const backwardPages: string[][] = [];
            let before: string | undefined;

            for (let step = 0; step <= rows.length + 1; step++) {
              const page = await api.projectTasks(
                before ? { last: pageSize, before } : { last: pageSize },
              );
              const pageIds: string[] = page.items.map(
                ({ node }: any) => node.id,
              );

              expect(pageIds.length).toBeLessThanOrEqual(pageSize);

              backwardPages.unshift(pageIds);
              if (!page.pagination.hasPrevious) {
                break;
              }
              before = page.pagination.previousCursor;
            }

            expect(backwardPages.flat()).toEqual(expectedIds);
          },
        ),
        { numRuns: 20 },
      );
    }),
  );
});

describe('@devmoods/fate universal scope enforcement', () => {
  test(
    'every SQL query across byIds, connection, cursorRow, loadRelation (one & many), and loadCounts includes the target table scope',
    isolate.transaction(async () => {
      const data = await seed(postgres);
      const t1 = await data.task(data.projects.spring, 'Task 1', {
        assigneeId: data.users.kari,
        status: 'todo',
      });
      const t2 = await data.task(data.projects.spring, 'Task 2', {
        assigneeId: data.users.ola,
        status: 'done',
      });
      const secretTask = await data.task(data.projects.secret, 'Secret Task', {
        assigneeId: data.users.nils,
        status: 'todo',
      });
      const c1 = await data.comment(t1, data.users.kari, 'Public comment');
      const secretComment = await data.comment(
        secretTask,
        data.users.nils,
        'Secret comment',
      );

      // Wrap every table's scope with a unique marker comment identifying that table
      const baseTables = tables();
      const scopeMarkerBySqlTable: Record<string, string | null> = {
        '"users"': '/*SCOPE:users*/',
        '"projects"': '/*SCOPE:projects*/',
        '"project_members"': '/*SCOPE:members*/',
        '"tasks"': '/*SCOPE:tasks*/',
        '"app"."comments"': '/*SCOPE:comments*/',
        '"labels"': null,
      };

      const instrumentedTables = Object.fromEntries(
        Object.entries(baseTables).map(([key, cfg]) => {
          if (!cfg.scope) {
            return [key, cfg];
          }
          const originalScope = cfg.scope;
          const marker = `/*SCOPE:${key}*/`;
          return [
            key,
            {
              ...cfg,
              scope: (ctx: Context) =>
                // oxlint-disable-next-line devmoods/sql-raw-literal -- a comment with a table name
                sql`${sql.raw(marker)} ${originalScope(ctx)}`,
            },
          ];
        }),
      );

      const queryMethods = new Set(['all', 'first', 'get', 'query']);
      const recordedQueries: string[] = [];
      const spyPostgres = new Proxy(postgres, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && queryMethods.has(prop)) {
            return (statement: SqlStatement | string, ...rest: unknown[]) => {
              const text =
                typeof statement === 'string' ? statement : statement.text;
              recordedQueries.push(text);
              return (
                target[prop as 'all' | 'first' | 'get' | 'query'] as (
                  ...args: unknown[]
                ) => unknown
              )(statement, ...rest);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as Postgres;

      const sources = createPostgresSources<Context>({
        postgres: spyPostgres,
        tables: instrumentedTables,
      });
      const open = createServer(sources);
      const ola = open(data.users.ola);

      const assertAllQueriesScoped = () => {
        expect(recordedQueries.length).toBeGreaterThan(0);

        for (const query of recordedQueries) {
          // Match the outer `FROM <table> t` of every source query
          const match = /FROM\s+((?:"[^"]+"\.)?"[^"]+")\s+t\b/.exec(query);

          expect(match).not.toBeNull();

          const sqlTable = match![1];

          expect(Object.hasOwn(scopeMarkerBySqlTable, sqlTable)).toBe(true);

          const expectedMarker = scopeMarkerBySqlTable[sqlTable];
          if (expectedMarker !== null) {
            expect(query).toContain(expectedMarker);
          }
        }
      };

      type ReadAction =
        | {
            kind: 'byIdProject';
            includeSecret: boolean;
            withRelations: boolean;
            withCounts: boolean;
          }
        | {
            kind: 'byIdTask';
            includeSecret: boolean;
            withAssignee: boolean;
            withComments: boolean;
            withCommentCount: boolean;
          }
        | { kind: 'byIdComment'; includeSecret: boolean }
        | {
            kind: 'listProjects';
            first?: number;
            last?: number;
            useAfter: boolean;
            useBefore: boolean;
          }
        | {
            kind: 'nestedTasksPage';
            useAfter: boolean;
            useBefore: boolean;
            size: number;
          }
        | { kind: 'outOfScopeCursor' };

      const actionArb: fc.Arbitrary<ReadAction> = fc.oneof(
        fc.record({
          kind: fc.constant('byIdProject' as const),
          includeSecret: fc.boolean(),
          withRelations: fc.boolean(),
          withCounts: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant('byIdTask' as const),
          includeSecret: fc.boolean(),
          withAssignee: fc.boolean(),
          withComments: fc.boolean(),
          withCommentCount: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant('byIdComment' as const),
          includeSecret: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant('listProjects' as const),
          first: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
          last: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
          useAfter: fc.boolean(),
          useBefore: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant('nestedTasksPage' as const),
          useAfter: fc.boolean(),
          useBefore: fc.boolean(),
          size: fc.integer({ min: 1, max: 2 }),
        }),
        fc.constant({ kind: 'outOfScopeCursor' as const }),
      );

      await fc.assert(
        fc.property(actionArb, async (action) => {
          recordedQueries.length = 0;

          if (action.kind === 'byIdProject') {
            const ids = action.includeSecret
              ? [data.projects.spring, data.projects.secret]
              : [data.projects.spring];
            const select = ['title'];
            if (action.withRelations) {
              select.push(
                'tasks.title',
                'openTasks.title',
                'members.role',
                'members.user.name',
              );
            }
            if (action.withCounts) {
              select.push('taskCount', 'doneCount');
            }
            const rows = await ola.byId('Project', ids, select);

            expect(rows.map((r: any) => r.id)).toEqual([data.projects.spring]);
          } else if (action.kind === 'byIdTask') {
            const ids = action.includeSecret ? [t1, t2, secretTask] : [t1, t2];
            const select = ['title'];
            if (action.withAssignee) {
              select.push('assignee.name');
            }
            if (action.withComments) {
              select.push('comments.body', 'comments.author.name');
            }
            if (action.withCommentCount) {
              select.push('commentCount');
            }
            const rows = await ola.byId('Task', ids, select);

            expect(rows.map((r: any) => r.id)).not.toContain(secretTask);
          } else if (action.kind === 'byIdComment') {
            const ids = action.includeSecret ? [c1, secretComment] : [c1];
            const rows = await ola.byId('Comment', ids, [
              'body',
              'author.name',
            ]);

            expect(rows.map((r: any) => r.id)).toEqual([c1]);
          } else if (action.kind === 'listProjects') {
            const args: Record<string, unknown> = {};
            if (action.useAfter) {
              args.first = action.first ?? 2;
              args.after = data.projects.spring;
            } else if (action.useBefore) {
              args.last = action.last ?? 2;
              args.before = data.projects.spring;
            } else if (action.first !== undefined) {
              args.first = action.first;
            } else if (action.last !== undefined) {
              args.last = action.last;
            }
            const conn = await ola.list('projects', ['title'], args);

            expect(conn.items.map(({ node }: any) => node.id)).not.toContain(
              data.projects.secret,
            );
          } else if (action.kind === 'nestedTasksPage') {
            const taskArgs: Record<string, unknown> = {};
            if (action.useAfter) {
              taskArgs.first = action.size;
              taskArgs.after = t1;
            } else if (action.useBefore) {
              taskArgs.last = action.size;
              taskArgs.before = t2;
            } else {
              taskArgs.first = action.size;
            }
            const [project] = await ola.byId(
              'Project',
              [data.projects.spring],
              ['tasks.title'],
              { tasks: taskArgs },
            );

            expect(
              project.tasks.items.map(({ node }: any) => node.id),
            ).not.toContain(secretTask);
          } else {
            // Attempting to use an out-of-scope row as a cursor must fail in cursorRow
            const res = await ola.send({
              kind: 'list',
              name: 'projects',
              select: ['title'],
              args: { first: 2, after: data.projects.secret },
            });

            expect(res.ok).toBe(false);
          }

          assertAllQueriesScoped();
        }),
        { numRuns: 40 },
      );
    }),
  );
});
