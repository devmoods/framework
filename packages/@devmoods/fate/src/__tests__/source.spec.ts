import { sql, type SqlStatement } from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';
import {
  count,
  dataView,
  FateRequestError,
  list,
  memo,
  resolveSourceById,
  resolveSourceConnection,
  type SourceDefinition,
  type SourceOrder,
} from '@nkzw/fate/server';

import {
  createServer,
  createSources,
  createTestPostgres,
  labelView,
  nodes,
  projectView,
  seed,
  tables,
  taskView,
  userView,
  type Context,
} from './utils.js';

import { createPostgresSources, isUuid } from '../source.js';

type View = SourceDefinition['view'];

const postgres = createTestPostgres();
const isolate = testIsolation(postgres);

afterAll(() => postgres.end());

async function setUp() {
  const data = await seed(postgres);
  const sources = createSources(postgres);
  const open = createServer(sources);
  return {
    ...data,
    sources,
    ola: open(data.users.ola),
    kari: open(data.users.kari),
    nils: open(data.users.nils),
    nobody: open(null),
  };
}

describe('reading by id', () => {
  test(
    'reads the selected fields of the rows the viewer may see',
    isolate.transaction(async () => {
      const { ola, nils, projects, users } = await setUp();

      expect(
        await ola.byId(
          'Project',
          [projects.spring, projects.secret],
          ['title'],
        ),
      ).toEqual([{ id: projects.spring, title: 'Spring' }]);
      expect(await nils.byId('Project', [projects.spring], ['title'])).toEqual(
        [],
      );
      // The people on your projects, and nobody else. Your own email only.
      expect(
        await ola.byId(
          'User',
          [users.ola, users.kari, users.nils],
          ['name', 'email'],
        ),
      ).toEqual(
        expect.arrayContaining([
          { id: users.ola, name: 'Ola', email: 'ola@example.com' },
          { id: users.kari, name: 'Kari', email: null },
        ]),
      );
      expect(await ola.byId('User', [users.nils], ['name'])).toEqual([]);
    }),
  );

  test(
    'finds nothing for ids that can not be ids, without a query',
    isolate.transaction(async () => {
      const { ola } = await setUp();
      const query = vi.spyOn(postgres, 'all');

      expect(await ola.byId('Project', ['not-a-uuid', '1'], ['title'])).toEqual(
        [],
      );
      expect(query).not.toHaveBeenCalled();
    }),
  );

  test(
    'reads tables with other ids, in other schemas',
    isolate.transaction(async () => {
      const { ola, task, projects, comment, users } = await setUp();
      const { id } = await postgres.get<{ id: number }>(
        sql`INSERT INTO labels (name) VALUES ('Urgent') RETURNING id`,
      );

      expect(await ola.byId('Label', [String(id), 'x'], ['name'])).toEqual([
        { id, name: 'Urgent' },
      ]);

      const taskId = await task(projects.spring, 'Rake');
      const commentId = await comment(taskId, users.kari, 'On it');

      expect(
        await ola.byId(
          'Comment',
          [commentId],
          ['body', 'author.name', 'byline'],
        ),
      ).toEqual([
        {
          id: commentId,
          body: 'On it',
          author: { id: users.kari, name: 'Kari' },
          byline: 'by Kari',
        },
      ]);
    }),
  );
});

describe('memo fields', () => {
  test(
    'read the relations they select, with their scope',
    isolate.transaction(async () => {
      const { ola, task, projects, comment, users } = await setUp();
      const taskId = await task(projects.spring, 'Rake');
      const kari = await comment(taskId, users.kari, 'On it');
      // Nils is not on the project. Ola can not see him.
      const nils = await comment(taskId, users.nils, 'Me too');

      const rows = await ola.byId('Comment', [kari, nils], ['byline']);

      expect(rows).toEqual(
        expect.arrayContaining([
          { id: kari, byline: 'by Kari' },
          { id: nils, byline: 'by somebody' },
        ]),
      );
    }),
  );

  test(
    'read the columns of `authorize.select`, and do not send them',
    isolate.transaction(async () => {
      const { ola, task, projects, comment, users } = await setUp();
      const taskId = await task(projects.spring, 'Rake');
      const mine = await comment(taskId, users.ola, 'Mine');
      const theirs = await comment(taskId, users.kari, 'Theirs');

      const rows = await ola.byId('Comment', [mine, theirs], ['editable']);

      expect(rows).toEqual(
        expect.arrayContaining([
          { id: mine, editable: true },
          { id: theirs, editable: null },
        ]),
      );
    }),
  );
});

describe('relations', () => {
  test(
    'reads one-to-one relations in one query, with their scope',
    isolate.transaction(async () => {
      const { ola, task, projects, users } = await setUp();
      const mine = await task(projects.spring, 'Rake', {
        assigneeId: users.kari,
      });
      const nobodys = await task(projects.spring, 'Paint');
      // Nils is not on the project. Ola can not see him.
      const theirs = await task(projects.spring, 'Mow', {
        assigneeId: users.nils,
      });

      const rows = await ola.byId(
        'Task',
        [mine, nobodys, theirs],
        ['title', 'assignee.name'],
      );
      const byTitle = Object.fromEntries(
        rows.map((row: any) => [row.title, row.assignee]),
      );

      expect(byTitle).toEqual({
        Rake: { id: users.kari, name: 'Kari' },
        Paint: null,
        Mow: null,
      });
    }),
  );

  test(
    'reads lists of children, in the order of the list',
    isolate.transaction(async () => {
      const { ola, task, projects, users } = await setUp();

      for (const title of ['B', 'A', 'C']) {
        await task(projects.spring, title);
      }
      await task(projects.spring, 'Old', { status: 'archived' });

      const [project] = await ola.byId(
        'Project',
        [projects.spring],
        [
          'kind',
          'tasks.title',
          'tasks.assignee.name',
          'openTasks.title',
          'members.role',
          'members.user.name',
        ],
      );

      expect(project.kind).toBe('project');
      expect(project.tasks.items[0].node.assignee).toBeNull();
      // `tasks` in the order of `list()`, `openTasks` in its own
      expect(nodes(project.tasks)).toEqual(['B', 'A', 'C', 'Old']);
      expect(nodes(project.openTasks)).toEqual(['C', 'B', 'A']);
      // No order given: by id
      expect(
        project.members.items.map(({ node }: any) => node.user.name).sort(),
      ).toEqual(['Kari', 'Ola']);
      expect(users).toBeDefined();
    }),
  );

  test(
    'reads at most `first` children per parent, and pages through them',
    isolate.transaction(async () => {
      const { ola, task, projects } = await setUp();

      for (const title of ['T1', 'T2', 'T3', 'T4', 'T5']) {
        await task(projects.spring, title);
      }
      const page = async (args: Record<string, unknown>) => {
        const [project] = await ola.byId(
          'Project',
          [projects.spring],
          ['tasks.title'],
          { tasks: args },
        );
        return project.tasks;
      };

      const first = await page({ first: 2 });

      expect(nodes(first)).toEqual(['T1', 'T2']);
      expect(first.pagination).toMatchObject({ hasNext: true });

      const second = await page({
        first: 2,
        after: first.pagination.nextCursor,
      });

      expect(nodes(second)).toEqual(['T3', 'T4']);
      expect(second.pagination).toMatchObject({
        hasNext: true,
        hasPrevious: true,
      });

      const end = await page({ first: 2, after: second.pagination.nextCursor });

      expect(nodes(end)).toEqual(['T5']);
      expect(end.pagination).toMatchObject({ hasNext: false });

      expect(nodes(await page({ last: 2 }))).toEqual(['T4', 'T5']);

      const before = await page({ last: 2, before: end.items[0].cursor });

      expect(nodes(before)).toEqual(['T3', 'T4']);
      expect(before.pagination).toMatchObject({ hasPrevious: true });
      // Without a size: a page of 20, the default of fate
      expect(nodes(await page({ before: end.items[0].cursor }))).toEqual([
        'T1',
        'T2',
        'T3',
        'T4',
      ]);
    }),
  );

  test(
    'reads one more child than `maxPageSize`, without `first`',
    isolate.transaction(async () => {
      const { sources, task, projects, users } = await setUp();
      const ola = createServer(sources, { maxPageSize: 2 })(users.ola);

      for (const title of ['T1', 'T2', 'T3', 'T4', 'T5']) {
        await task(projects.spring, title);
      }

      const query = vi.spyOn(postgres, 'all');

      const [project] = await ola.byId(
        'Project',
        [projects.spring],
        ['tasks.title'],
      );

      expect(nodes(project.tasks)).toEqual(['T1', 'T2']);
      expect(project.tasks.pagination).toMatchObject({ hasNext: true });

      // The project, and three of the five tasks
      const rows = await Promise.all(
        query.mock.results.map(({ value }) => value as Promise<unknown[]>),
      );

      expect(rows.map((found) => found.length)).toEqual([1, 3]);
    }),
  );

  test(
    'limits each parent on its own',
    isolate.transaction(async () => {
      const { ola, task, projects, users } = await setUp();
      const one = await task(projects.spring, 'One');
      const two = await task(projects.spring, 'Two');

      for (const body of ['a', 'b', 'c']) {
        await setComment(one, users.ola, body);
        await setComment(two, users.ola, body.toUpperCase());
      }

      const rows = await ola.byId(
        'Task',
        [one, two],
        ['title', 'comments.body', 'comments.author.name', 'commentCount'],
        { comments: { first: 2 } },
      );
      const byTitle = Object.fromEntries(
        rows.map((row: any) => [
          row.title,
          [nodes(row.comments, 'body'), row.commentCount],
        ]),
      );

      expect(byTitle).toEqual({
        One: [['a', 'b'], 3],
        Two: [['A', 'B'], 3],
      });

      const lastRows = await ola.byId(
        'Task',
        [one, two],
        ['title', 'comments.body'],
        { comments: { last: 2 } },
      );
      const lastByTitle = Object.fromEntries(
        lastRows.map((row: any) => [
          row.title,
          {
            bodies: nodes(row.comments, 'body'),
            hasPrevious: row.comments.pagination.hasPrevious,
          },
        ]),
      );

      expect(lastByTitle).toEqual({
        One: { bodies: ['b', 'c'], hasPrevious: true },
        Two: { bodies: ['B', 'C'], hasPrevious: true },
      });
    }),
  );

  test(
    'stops the index scan at the page size for nested lists',
    isolate.transaction(async () => {
      const { users } = await setUp();
      const projectIds: string[] = [];

      for (const title of ['P1', 'P2', 'P3']) {
        const { id } = await postgres.get<{ id: string }>(
          sql`INSERT INTO projects (title) VALUES (${title}) RETURNING id`,
        );
        await postgres.query(sql`
          INSERT INTO project_members (project_id, user_id, role)
          VALUES (${id}, ${users.ola}, 'owner')
        `);
        await postgres.query(sql`
          INSERT INTO tasks (project_id, title, created_at)
          SELECT
            ${id},
            'T' || g,
            timestamptz '2026-01-01' + (g * interval '1 second')
          FROM generate_series(1, 50) g
        `);
        projectIds.push(id);
      }

      await postgres.query(
        sql`CREATE INDEX tasks_project_created_id ON tasks (project_id, created_at ASC, id ASC)`,
      );
      await postgres.query(sql`ANALYZE tasks`);
      await postgres.query(sql`SET LOCAL enable_seqscan = off`);

      const sources = createPostgresSources<Context>({
        postgres,
        tables: {
          ...tables(),
          tasks: { ...tables().tasks!, scope: null },
        },
      });
      const ola = createServer(sources)(users.ola);

      interface PlanNode {
        'Node Type': string;
        'Actual Rows'?: number;
        'Actual Loops'?: number;
        Plans?: PlanNode[];
      }

      const findIndexScan = (node: PlanNode): PlanNode | undefined => {
        if (node['Node Type'].includes('Index')) {
          return node;
        }
        for (const child of node.Plans ?? []) {
          const found = findIndexScan(child);
          if (found) {
            return found;
          }
        }
        return undefined;
      };

      const explainNested = async (
        ids: string[],
        taskArgs: Record<string, unknown>,
      ) => {
        const spy = vi.spyOn(postgres, 'all');
        const result = await ola.byId(
          'Project',
          ids,
          ['title', 'tasks.title'],
          { tasks: taskArgs },
        );
        // Call 0 loads projects, call 1 loads nested tasks
        const statement = spy.mock.calls[1]![0] as SqlStatement;
        spy.mockRestore();
        const [
          {
            'QUERY PLAN': [plan],
          },
        ] = await postgres.all<{
          'QUERY PLAN': [{ Plan: PlanNode }];
        }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`);
        return { result, indexScan: findIndexScan(plan.Plan)! };
      };

      // Multiple parents, forward page: 3 rows per parent (first + 1), not 50
      const forward = await explainNested(projectIds, { first: 2 });

      expect(forward.indexScan['Actual Rows']).toBe(3);
      expect(forward.indexScan['Actual Loops']).toBe(3);
      expect(
        forward.result.map((project: any) => nodes(project.tasks)),
      ).toEqual([
        ['T1', 'T2'],
        ['T1', 'T2'],
        ['T1', 'T2'],
      ]);

      // Multiple parents, backward page: backward index scan stops at 3 per parent
      const backward = await explainNested(projectIds, { last: 2 });

      expect(backward.indexScan['Actual Rows']).toBe(3);
      expect(backward.indexScan['Actual Loops']).toBe(3);
      expect(
        backward.result.map((project: any) => nodes(project.tasks)),
      ).toEqual([
        ['T49', 'T50'],
        ['T49', 'T50'],
        ['T49', 'T50'],
      ]);

      // Single parent: direct LIMIT stops at 3 rows
      const single = await explainNested([projectIds[0]!], { first: 2 });

      expect(single.indexScan['Actual Rows']).toBe(3);
      expect(single.indexScan['Actual Loops']).toBe(1);
      expect(nodes(single.result[0].tasks)).toEqual(['T1', 'T2']);
    }),
  );

  test(
    'says when the row of a cursor is gone, or not one',
    isolate.transaction(async () => {
      const { ola, task, projects } = await setUp();
      const first = await task(projects.spring, 'T1');
      await task(projects.spring, 'T2');
      const page = (after: unknown) =>
        ola.send({
          kind: 'byId',
          type: 'Project',
          ids: [projects.spring],
          select: ['tasks.title'],
          selectionArgs: { tasks: { first: 1, after } },
        });

      expect(await page(first)).toMatchObject({ ok: true });

      await postgres.query(sql`DELETE FROM tasks WHERE id = ${first}`);
      for (const cursor of [first, 'not-an-id']) {
        expect(await page(cursor)).toMatchObject({
          ok: false,
          error: {
            code: 'BAD_REQUEST',
            message: 'The list has changed. Load the page again.',
          },
        });
      }

      // fate refuses a cursor that is not a string before the source sees it
      expect(await page(5)).toMatchObject({
        ok: false,
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid pagination arguments.',
        },
      });
    }),
  );

  test(
    'counts children, with filters',
    isolate.transaction(async () => {
      const { ola, task, projects } = await setUp();
      await task(projects.spring, 'One', { status: 'done' });
      await task(projects.spring, 'Two', { status: 'done' });
      await task(projects.spring, 'Three');
      await task(projects.spring, 'Old', { status: 'archived' });
      setPoolCounts(2);
      const reads = trackReads();

      const [project] = await ola.byId(
        'Project',
        [projects.spring],
        ['taskCount', 'doneCount'],
      );

      expect(project).toMatchObject({ taskCount: 4, doneCount: 2 });
      expect(reads.peak).toBe(1);
    }),
  );
});

async function setComment(taskId: string, authorId: string, body: string) {
  await postgres.query(sql`
    INSERT INTO app.comments (task_id, author_id, body)
    VALUES (${taskId}, ${authorId}, ${body})
  `);
}

describe('lists', () => {
  test(
    'pages through the rows the viewer may see, both ways',
    isolate.transaction(async () => {
      const { ola, nils, users } = await setUp();

      for (const n of [1, 2, 3, 4, 5]) {
        const { id } = await postgres.get<{ id: string }>(
          sql`INSERT INTO projects (title) VALUES (${`P${n}`}) RETURNING id`,
        );
        await postgres.query(sql`
          INSERT INTO project_members (project_id, user_id) VALUES (${id}, ${users.ola})
        `);
      }
      // The same time for all, so the id decides
      await postgres.query(sql`UPDATE projects SET created_at = '2026-01-01'`);

      const all = await ola.list('projects', ['title'], { first: 10 });
      const titles = nodes(all);

      expect(titles).toHaveLength(6);
      expect(titles).not.toContain('Secret');

      const first = await ola.list('projects', ['title'], { first: 4 });

      expect(nodes(first)).toEqual(titles.slice(0, 4));
      expect(first.pagination).toMatchObject({ hasNext: true });

      const second = await ola.list('projects', ['title'], {
        first: 4,
        after: first.pagination.nextCursor,
      });

      expect(nodes(second)).toEqual(titles.slice(4));
      expect(second.pagination).toMatchObject({ hasNext: false });

      const back = await ola.list('projects', ['title'], {
        last: 3,
        before: second.items[0].cursor,
      });

      expect(nodes(back)).toEqual(titles.slice(1, 4));
      expect(back.pagination).toMatchObject({ hasPrevious: true });

      // A cursor of a row the viewer can not see is like one that is gone
      await expect(
        nils.list('projects', ['title'], {
          first: 1,
          after: first.items[0].cursor,
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }),
  );

  test(
    'gives nobody nothing',
    isolate.transaction(async () => {
      const { nobody } = await setUp();

      expect((await nobody.list('projects', ['title'])).items).toEqual([]);
    }),
  );

  test(
    'takes more filters, and other orders',
    isolate.transaction(async () => {
      const { sources, task, projects, users } = await setUp();
      await task(projects.spring, 'Late', { dueOn: '2026-06-01' });
      await task(projects.spring, 'Soon', { dueOn: '2026-05-01' });
      await task(projects.spring, 'Done', {
        status: 'done',
        dueOn: '2026-04-01',
      });
      const ctx: Context = { userId: users.ola };
      const read = (cursor?: string) =>
        resolveSourceConnection({
          ctx,
          cursor,
          direction: 'forward',
          extra: { where: sql`t.status = 'todo'` },
          input: { select: ['title'] },
          orderBy: [{ field: 'dueOn', direction: 'asc' }],
          registry: sources.registry,
          source: sources.getSource(taskView),
          take: 1,
        });

      const [soon] = await read();

      expect(soon).toEqual({ id: expect.any(String), title: 'Soon' });
      expect(await read(soon!.id as string)).toEqual([
        { id: expect.any(String), title: 'Late' },
      ]);

      // Rows with no value can not be a cursor
      const none = await task(projects.spring, 'Some day');

      await expect(read(none)).rejects.toThrow(
        'Task.dueOn is null in the row of the cursor. Order lists by columns that are not null.',
      );
    }),
  );

  test(
    'pages through a table with other ids',
    isolate.transaction(async () => {
      const { ola } = await setUp();
      await postgres.query(
        sql`INSERT INTO labels (name) VALUES ('a'), ('b'), ('c')`,
      );
      const first = await ola.list('labels', ['name'], { first: 2 });

      expect(nodes(first, 'name')).toEqual(['a', 'b']);

      const next = await ola.list('labels', ['name'], {
        first: 2,
        after: first.pagination.nextCursor,
      });

      expect(nodes(next, 'name')).toEqual(['c']);
    }),
  );

  test(
    'pages with same-direction and mixed-direction multi-column orders and nulls',
    isolate.transaction(async () => {
      const { sources, task, projects, users } = await setUp();
      await task(projects.spring, 'A', {
        status: 'alpha',
        dueOn: '2026-05-01',
      });
      await task(projects.spring, 'B', {
        status: 'alpha',
        dueOn: '2026-05-01',
      });
      await task(projects.spring, 'C', { status: 'beta', dueOn: '2026-06-01' });
      await task(projects.spring, 'D', { status: 'beta' });
      await postgres.query(
        sql`UPDATE tasks SET created_at = '2026-01-01T00:00:00Z'`,
      );

      const ctx: Context = { userId: users.ola };
      const source = sources.getSource(taskView);

      const readAll = async (
        orderBy: SourceOrder,
        direction: 'forward' | 'backward',
      ) => {
        const ids: string[] = [];
        let cursor: string | undefined;

        for (let step = 0; step < 10; step++) {
          const page = await resolveSourceConnection({
            ctx,
            cursor,
            direction,
            input: { select: ['title'] },
            orderBy,
            registry: sources.registry,
            source,
            take: 2,
          });
          const pageIds = page.map((row) => row.id as string);
          if (direction === 'forward') {
            ids.push(...pageIds);
          } else {
            ids.unshift(...pageIds);
          }
          if (page.length < 2) {
            break;
          }
          cursor = direction === 'forward' ? pageIds.at(-1) : pageIds[0];
        }
        return ids;
      };

      // Same direction (desc, desc), mixed (asc, desc, desc), and nullable dueOn
      const sameDesc: SourceOrder = [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ];
      const expectedSameDesc = (
        await postgres.all<{ id: string }>(
          sql`SELECT id FROM tasks ORDER BY created_at DESC, id DESC`,
        )
      ).map((r) => r.id);

      expect(await readAll(sameDesc, 'forward')).toEqual(expectedSameDesc);
      expect(await readAll(sameDesc, 'backward')).toEqual(expectedSameDesc);

      const mixed: SourceOrder = [
        { field: 'status', direction: 'asc' },
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ];
      const expectedMixed = (
        await postgres.all<{ id: string }>(
          sql`SELECT id FROM tasks ORDER BY status ASC, created_at DESC, id DESC`,
        )
      ).map((r) => r.id);

      expect(await readAll(mixed, 'forward')).toEqual(expectedMixed);
      expect(await readAll(mixed, 'backward')).toEqual(expectedMixed);

      // Multi-column leading run before a direction change: (status, title) >= ...
      const multiLead: SourceOrder = [
        { field: 'status', direction: 'asc' },
        { field: 'title', direction: 'asc' },
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'asc' },
      ];
      const expectedMultiLead = (
        await postgres.all<{ id: string }>(
          sql`SELECT id FROM tasks ORDER BY status ASC, title ASC, created_at DESC, id ASC`,
        )
      ).map((r) => r.id);

      expect(await readAll(multiLead, 'forward')).toEqual(expectedMultiLead);
      expect(await readAll(multiLead, 'backward')).toEqual(expectedMultiLead);

      // With NULL due_on: cursor paging excludes rows with NULL due_on
      const dated = await resolveSourceConnection({
        ctx,
        direction: 'forward',
        input: { select: ['title'] },
        orderBy: [
          { field: 'dueOn', direction: 'asc' },
          { field: 'id', direction: 'asc' },
        ],
        registry: sources.registry,
        source,
        take: 1,
      });
      const afterFirst = await resolveSourceConnection({
        ctx,
        cursor: dated[0]!.id as string,
        direction: 'forward',
        input: { select: ['title'] },
        orderBy: [
          { field: 'dueOn', direction: 'asc' },
          { field: 'id', direction: 'asc' },
        ],
        registry: sources.registry,
        source,
        take: 10,
      });

      const expectedDated = (
        await postgres.all<{ title: string }>(
          sql`SELECT title FROM tasks WHERE due_on IS NOT NULL ORDER BY due_on ASC, id ASC`,
        )
      ).map((r) => r.title);

      expect([dated[0]!.title, ...afterFirst.map((r) => r.title)]).toEqual(
        expectedDated,
      );
    }),
  );

  test(
    'seeks into the index for keyset pagination',
    isolate.transaction(async () => {
      const { projects, users } = await setUp();
      await postgres.query(sql`
        INSERT INTO tasks (project_id, title, status, created_at)
        SELECT
          ${projects.spring},
          'T' || g,
          CASE WHEN g <= 15 THEN 'alpha' WHEN g <= 30 THEN 'beta' ELSE 'gamma' END,
          timestamptz '2026-01-01' + (g * interval '1 second')
        FROM generate_series(1, 45) g
      `);
      await postgres.query(
        sql`CREATE INDEX tasks_created_asc_id_asc ON tasks (created_at ASC, id ASC)`,
      );
      await postgres.query(
        sql`CREATE INDEX tasks_created_desc_id_asc ON tasks (created_at DESC, id ASC)`,
      );
      await postgres.query(
        sql`CREATE INDEX tasks_status_created_id ON tasks (status ASC, created_at DESC, id DESC)`,
      );
      await postgres.query(sql`ANALYZE tasks`);
      await postgres.query(sql`SET LOCAL enable_seqscan = off`);

      const sources = createPostgresSources<Context>({
        postgres,
        tables: {
          ...tables(),
          tasks: { ...tables().tasks!, scope: null },
        },
      });
      const source = sources.getSource(taskView);
      const ctx: Context = { userId: users.ola };

      interface PlanNode {
        'Node Type': string;
        'Index Cond'?: string;
        'Rows Removed by Filter'?: number;
        Plans?: PlanNode[];
      }

      const findIndexScan = (node: PlanNode): PlanNode | undefined => {
        if (node['Node Type'].includes('Index')) {
          return node;
        }
        for (const child of node.Plans ?? []) {
          const found = findIndexScan(child);
          if (found) {
            return found;
          }
        }
        return undefined;
      };

      const totalFiltered = (node: PlanNode): number =>
        (node['Rows Removed by Filter'] ?? 0) +
        (node.Plans ?? []).reduce(
          (sum, child) => sum + totalFiltered(child),
          0,
        );

      const explainPage = async (
        orderBy: SourceOrder,
        cursor: string,
        direction: 'forward' | 'backward',
      ) => {
        const spy = vi.spyOn(postgres, 'all');
        await resolveSourceConnection({
          ctx,
          cursor,
          direction,
          input: { select: ['title'] },
          orderBy,
          registry: sources.registry,
          source,
          take: 5,
        });
        const statement = spy.mock.calls[0]![0] as SqlStatement;
        spy.mockRestore();
        const [
          {
            'QUERY PLAN': [plan],
          },
        ] = await postgres.all<{
          'QUERY PLAN': [{ Plan: PlanNode }];
        }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`);
        return {
          indexScan: findIndexScan(plan.Plan)!,
          filtered: totalFiltered(plan.Plan),
        };
      };

      const midAsc = (
        await postgres.get<{ id: string }>(
          sql`SELECT id FROM tasks ORDER BY created_at ASC, id ASC OFFSET 22 LIMIT 1`,
        )
      ).id;

      // Same-direction order: row-value Index Cond skips all prior rows
      const ascPlan = await explainPage(
        [
          { field: 'createdAt', direction: 'asc' },
          { field: 'id', direction: 'asc' },
        ],
        midAsc,
        'forward',
      );

      expect(ascPlan.indexScan['Index Cond']).toContain('created_at');
      expect(ascPlan.filtered).toBe(0);

      // Backward same-direction order also seeks directly via Index Cond
      const ascBackPlan = await explainPage(
        [
          { field: 'createdAt', direction: 'asc' },
          { field: 'id', direction: 'asc' },
        ],
        midAsc,
        'backward',
      );

      expect(ascBackPlan.indexScan['Index Cond']).toContain('created_at');
      expect(ascBackPlan.filtered).toBe(0);

      // Mixed direction (e.g. orderBy: [{ createdAt: 'desc' }] + fate's id ASC)
      const descPlan = await explainPage(
        [
          { field: 'createdAt', direction: 'desc' },
          { field: 'id', direction: 'asc' },
        ],
        midAsc,
        'forward',
      );

      expect(descPlan.indexScan['Index Cond']).toContain('created_at');
      expect(descPlan.filtered).toBeLessThanOrEqual(1);

      // Multi-column mixed direction skips earlier leading-key partitions
      const midMixed = (
        await postgres.get<{ id: string }>(
          sql`SELECT id FROM tasks ORDER BY status ASC, created_at DESC, id DESC OFFSET 22 LIMIT 1`,
        )
      ).id;
      const mixedPlan = await explainPage(
        [
          { field: 'status', direction: 'asc' },
          { field: 'createdAt', direction: 'desc' },
          { field: 'id', direction: 'desc' },
        ],
        midMixed,
        'forward',
      );

      expect(mixedPlan.indexScan['Index Cond']).toContain('status');
      expect(mixedPlan.filtered).toBeLessThan(15);
    }),
  );
});

test('reads at the same time outside a transaction', async () => {
  const data = await seed(postgres);
  const sources = createSources(postgres);
  const ola = createServer(sources)(data.users.ola);
  const taskId = await data.task(data.projects.spring, 'Rake', {
    assigneeId: data.users.kari,
  });
  const query = vi.spyOn(postgres, 'all');

  const [task] = await ola.byId(
    'Task',
    [taskId],
    ['title', 'assignee.name', 'comments.body', 'commentCount'],
  );

  expect(task).toMatchObject({
    title: 'Rake',
    assignee: { name: 'Kari' },
    comments: { items: [] },
    commentCount: 0,
  });
  // The task, then the assignee, the comments and the count at once
  expect(query).toHaveBeenCalledTimes(4);
});

function setPoolCounts(idle: number, waiting = 0) {
  const pool = postgres.getCurrentPool();
  vi.spyOn(pool, 'idleCount', 'get').mockReturnValue(idle);
  vi.spyOn(pool, 'waitingCount', 'get').mockReturnValue(waiting);
}

function trackReads() {
  const all = postgres.all;
  let active = 0;
  const reads = { total: 0, peak: 0 };

  vi.spyOn(postgres, 'all').mockImplementation(async (...args) => {
    reads.total++;
    active++;
    reads.peak = Math.max(reads.peak, active);
    try {
      return await all(...args);
    } finally {
      active--;
    }
  });

  return reads;
}

test.each([
  { idle: 2, waiting: 0, peak: 2 },
  { idle: 1, waiting: 0, peak: 1 },
  { idle: 2, waiting: 1, peak: 1 },
])(
  'schedules project counts with idleCount=$idle and waitingCount=$waiting',
  async ({ idle, waiting, peak }) => {
    const { ola, projects, task } = await setUp();
    await task(projects.spring, 'Rake', { status: 'done' });
    await task(projects.spring, 'Sweep');
    setPoolCounts(idle, waiting);
    const reads = trackReads();

    const page = await ola.list('projects', ['taskCount', 'doneCount']);

    expect(nodes(page, 'taskCount')).toEqual([2]);
    expect(nodes(page, 'doneCount')).toEqual([1]);
    expect(reads).toEqual({ total: 3, peak });
  },
);

/** The sources, with another view of projects with only the task lists. */
function withProjectView(view: View) {
  const { tasks, openTasks } = tables().projects!.relations!;
  return createPostgresSources<Context>({
    postgres,
    tables: {
      ...tables(),
      projects: {
        ...tables().projects!,
        view,
        relations: { tasks, openTasks },
      },
    },
  });
}

describe('errors', () => {
  test('reports the first count failure in selection order and can retry', async () => {
    const { users, projects, sources } = await setUp();
    setPoolCounts(2);
    const read = () =>
      resolveSourceById({
        ctx: { userId: users.ola },
        id: projects.spring,
        input: { select: ['taskCount', 'doneCount'] },
        registry: sources.registry,
        source: sources.getSource(projectView),
      });
    const first = new Error('task count failed');
    const all = postgres.all;
    const query = vi
      .spyOn(postgres, 'all')
      .mockImplementationOnce(all)
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        throw first;
      })
      .mockRejectedValueOnce(new Error('done count failed'));

    await expect(read()).rejects.toBe(first);

    query.mockRestore();

    await expect(read()).resolves.toMatchObject({ taskCount: 0, doneCount: 0 });
  });

  test(
    'go through mapError',
    isolate.transaction(async () => {
      const data = await seed(postgres);
      const mapError = vi.fn(
        () => new FateRequestError('FORBIDDEN', 'Not today'),
      );
      const sources = createSources(postgres, { mapError });
      vi.spyOn(postgres, 'all').mockRejectedValueOnce(new Error('boom'));

      await expect(
        resolveSourceById({
          ctx: { userId: data.users.ola },
          id: data.projects.spring,
          input: { select: ['title'] },
          registry: sources.registry,
          source: sources.getSource(sources.getSource(userView)),
        }),
      ).rejects.toThrow('Not today');
      expect(mapError).toHaveBeenCalledWith(new Error('boom'));
    }),
  );

  test(
    'are thrown as they are without mapError',
    isolate.transaction(async () => {
      const data = await seed(postgres);
      const sources = createSources(postgres);
      const ctx = { userId: data.users.ola };
      const read = (id: string) =>
        resolveSourceById({
          ctx,
          id,
          input: { select: ['title'] },
          registry: sources.registry,
          source: sources.getSource(taskView),
        });

      expect(await read(data.projects.spring)).toBeNull();

      vi.spyOn(postgres, 'all').mockRejectedValueOnce(new Error('boom'));

      await expect(read(data.projects.spring)).rejects.toThrow('boom');
    }),
  );

  test(
    'say which counts are not supported',
    isolate.transaction(async () => {
      const data = await seed(postgres);
      const read = async (countView: View, select: string[]) => {
        const sources = withProjectView(countView);
        return resolveSourceById({
          ctx: { userId: data.users.ola },
          id: data.projects.spring,
          input: { select },
          registry: sources.registry,
          source: sources.getSource(countView),
        });
      };
      const base = {
        id: true as const,
        tasks: list(taskView),
        openTasks: list(taskView),
      };

      const twice = dataView<any>('Project')({
        ...base,
        a: memo({
          select: { n: count('tasks', { where: { status: 'done' } }) },
          resolve: (_row: any, { n }) => n,
        }),
        b: memo({
          select: { n: count('tasks') },
          resolve: (_row: any, { n }) => n,
        }),
      });

      await expect(read(twice, ['a', 'b'])).rejects.toThrow(
        "Only one count('tasks') per view is supported on Project",
      );

      const notMany = dataView<any>('Project')({
        ...base,
        a: memo({
          select: { n: count('title') },
          resolve: (_row: any, { n }) => n,
        }),
      });

      await expect(read(notMany, ['a'])).rejects.toThrow(
        "count('title') on Project needs a many relation",
      );

      const drizzle = dataView<any>('Project')({
        ...base,
        a: memo({
          select: { n: count('tasks', { where: () => undefined }) },
          resolve: (_row: any, { n }) => n,
        }),
      });

      await expect(read(drizzle, ['a'])).rejects.toThrow(
        "count('tasks') on Project: where must be an object of fields and values, or sql``",
      );
    }),
  );
});

describe('counts with filters', () => {
  test(
    'take null, sql and nothing',
    isolate.transaction(async () => {
      const { task, projects, users } = await setUp();
      await task(projects.spring, 'Mine', { assigneeId: users.ola });
      await task(projects.spring, 'Free');
      await task(projects.spring, 'Done', { status: 'done' });
      const countView = dataView<any>('Project')({
        id: true,
        tasks: list(taskView),
        openTasks: list(taskView),
        free: memo({
          select: { n: count('tasks', { where: { assigneeId: null } }) },
          resolve: (_row: any, { n }) => n,
        }),
        done: memo({
          select: {
            n: count('openTasks', { where: sql`t.status = 'done'` as never }),
          },
          resolve: (_row: any, { n }) => n,
        }),
      });
      const allView = dataView<any>('Project')({
        id: true,
        tasks: list(taskView),
        openTasks: list(taskView),
        all: memo({
          select: { n: count('tasks', { where: {} }) },
          resolve: (_row: any, { n }) => n,
        }),
      });

      for (const [view, select, expected] of [
        [countView, ['free', 'done'], { free: 2, done: 1 }],
        [allView, ['all'], { all: 3 }],
      ] as const) {
        const sources = withProjectView(view);

        expect(
          await resolveSourceById({
            ctx: { userId: users.ola },
            id: projects.spring,
            input: { select: [...select] },
            registry: sources.registry,
            source: sources.getSource(view),
          }),
        ).toMatchObject(expected);
      }
    }),
  );
});

describe('the tables', () => {
  const create = (overrides: Record<string, unknown>) => () =>
    createPostgresSources<Context>({
      postgres,
      tables: { ...tables(), ...overrides } as never,
    });

  test('must have one table per view', () => {
    expect(create({ people: { view: userView, scope: null } })).toThrow(
      'tables.people and tables.users have the same fate view',
    );
  });

  test('must say who may read them', () => {
    expect(
      create({ labels: { ...tables().labels, scope: undefined } }),
    ).toThrow(
      'tables.labels has no scope. Give the rows the viewer may read, or scope: null for a table everybody may read.',
    );
  });

  test('must say how every relation is stored', () => {
    expect(create({ tasks: { ...tables().tasks, relations: {} } })).toThrow(
      'Task.assignee is a data view. Add it to tables.tasks.relations.',
    );
    expect(
      create({
        tasks: {
          ...tables().tasks,
          relations: {
            ...tables().tasks!.relations,
            title: { kind: 'one', localKey: 'titleId' },
          },
        },
      }),
    ).toThrow('tables.tasks.relations.title: Task.title is not a data view');
    expect(
      create({
        tasks: {
          ...tables().tasks,
          relations: {
            ...tables().tasks!.relations,
            assignee: { kind: 'many', foreignKey: 'id' },
          },
        },
      }),
    ).toThrow(
      'tables.tasks.relations.assignee: Task.assignee is not a list. Use kind: one.',
    );
    expect(
      create({
        tasks: {
          ...tables().tasks,
          relations: {
            ...tables().tasks!.relations,
            comments: { kind: 'one', localKey: 'id' },
          },
        },
      }),
    ).toThrow(
      'tables.tasks.relations.comments: Task.comments is a list. Use kind: many.',
    );
  });

  test('must have the views of all relations', () => {
    const { comments: _, ...rest } = tables();

    expect(() =>
      createPostgresSources<Context>({ postgres, tables: rest }),
    ).toThrow('No table is registered for the fate view Comment');
  });

  test('give the source of a view, or the source given', () => {
    const sources = createSources(postgres);
    const source = sources.getSource(labelView);

    expect(source.view).toBe(labelView);
    expect(sources.getSource(source)).toBe(source);
  });
});

test('isUuid', () => {
  expect(isUuid('7f1d6f5e-3b8a-4c1e-9f0a-2b3c4d5e6f70')).toBe(true);
  expect(isUuid('7F1D6F5E-3B8A-4C1E-9F0A-2B3C4D5E6F70')).toBe(true);
  expect(isUuid('7f1d6f5e-3b8a-4c1e-9f0a-2b3c4d5e6f7')).toBe(false);
  expect(isUuid("' OR 1=1 --")).toBe(false);
});
