import * as extras from '@devmoods/express-extras';
import { IntegrityError, sql } from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createApp, createProject, createUser, takeEmails } from './utils.js';

import { loginRateLimits } from '../api/index.js';
import { seed } from '../api/seed.js';
import { email, postgres } from '../api/setup.js';
import { toFateError } from '../fate/errors.js';
import { live } from '../fate/live.js';
import { fate, INVITES_PER_DAY } from '../fate/server.js';

const isolate = testIsolation(postgres);

/** Ola owns a project, Kari is on it, and Nils is not. */
async function setUp() {
  const [ola, kari, nils] = [
    await createUser('Ola'),
    await createUser('Kari'),
    await createUser('Nils'),
  ];
  const app = await createApp();
  const browsers = {
    ola: await app.open(ola),
    kari: await app.open(kari),
    nils: await app.open(nils),
    nobody: await app.open(),
  };
  const projectId = await createProject(browsers.ola, kari);
  // The invite of Kari
  await takeEmails();
  return { app, users: { ola, kari, nils }, projectId, ...browsers };
}

describe('reading', () => {
  test(
    'gives the projects of the viewer, with the tasks and the people',
    isolate.transaction(async () => {
      const { ola: browser, projectId } = await setUp();
      await browser.mutate('task.create', { projectId, title: 'Rake' });
      await browser.mutate('task.create', { projectId, title: 'Paint' });

      const projects = await browser.list('projects', [
        'title',
        'taskCount',
        'tasks.title',
        'members.role',
        'members.user.name',
        'members.user.email',
      ]);

      expect(projects.items).toHaveLength(1);

      const project = projects.items[0].node;

      expect(project).toMatchObject({
        id: projectId,
        title: 'Spring dugnad',
        taskCount: 2,
      });
      expect(project.tasks.items.map(({ node }: any) => node.title)).toEqual([
        'Rake',
        'Paint',
      ]);
      // The email of the others is hidden, not your own
      expect(
        project.members.items.map(({ node }: any) => [
          node.role,
          node.user.name,
          node.user.email,
        ]),
      ).toEqual([
        ['owner', 'Ola', expect.stringContaining('@example.com')],
        ['member', 'Kari', null],
      ]);
    }),
  );

  test(
    'keeps the tasks of each project in order when read together',
    isolate.transaction(async () => {
      const { ola, projectId } = await setUp();
      const other = await createProject(ola);
      const empty = await createProject(ola);
      await ola.mutate('task.create', { projectId, title: 'Rake' });
      await ola.mutate('task.create', { projectId: other, title: 'Paint' });
      await ola.mutate('task.create', { projectId, title: 'Mow' });

      const projects = await ola.list('projects', ['tasks.title']);

      expect(projects.items).toMatchObject([
        { node: { id: empty, tasks: { items: [] } } },
        {
          node: { id: other, tasks: { items: [{ node: { title: 'Paint' } }] } },
        },
        {
          node: {
            id: projectId,
            tasks: {
              items: [{ node: { title: 'Rake' } }, { node: { title: 'Mow' } }],
            },
          },
        },
      ]);
    }),
  );

  test(
    'gives nothing of projects the viewer is not on',
    isolate.transaction(async () => {
      const { nils, projectId, ola, users } = await setUp();
      const { id: taskId } = await ola.mutate(
        'task.create',
        { projectId, title: 'Rake' },
        ['id'],
      );

      expect((await nils.list('projects', ['title'])).items).toEqual([]);
      expect(await nils.byId('Project', [projectId], ['title'])).toEqual([]);
      expect(await nils.byId('Task', [taskId], ['title'])).toEqual([]);
      // Nor people they share no project with
      expect(await nils.byId('User', [users.kari.id], ['name'])).toEqual([]);
    }),
  );

  test(
    'says who must log in',
    isolate.transaction(async () => {
      const { nobody } = await setUp();

      expect(await nobody.query('viewer', ['name'])).toBeNull();
      expect((await nobody.list('projects', ['title'])).items).toEqual([]);
      await expect(
        nobody.mutate('project.create', { title: 'Mine' }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }),
  );

  test(
    'gives the open tasks of the viewer',
    isolate.transaction(async () => {
      const { ola, kari, projectId, users } = await setUp();
      const ids: string[] = [];

      for (const title of ['One', 'Two', 'Three']) {
        const { id } = await ola.mutate('task.create', { projectId, title }, [
          'id',
        ]);
        ids.push(id);
      }
      await ola.mutate('task.update', {
        id: ids[0],
        assigneeId: users.kari.id,
      });
      await ola.mutate('task.update', {
        id: ids[1],
        assigneeId: users.kari.id,
        status: 'done',
      });

      const viewer = await kari.query('viewer', ['name', 'openTasks.title']);

      expect(viewer.openTasks.items.map(({ node }: any) => node.title)).toEqual(
        ['One'],
      );
    }),
  );

  test(
    'pages the lists of the viewer, and of what a mutation gives back',
    isolate.transaction(async () => {
      const { ola, projectId, users } = await setUp();

      for (const title of ['One', 'Two', 'Three']) {
        const { id } = await ola.mutate('task.create', { projectId, title }, [
          'id',
        ]);
        await ola.mutate('task.update', { id, assigneeId: users.ola.id });
      }

      const viewer = await ola.query('viewer', ['openTasks.title'], undefined, {
        openTasks: { first: 2 },
      });

      expect(viewer.openTasks.items).toHaveLength(2);
      expect(viewer.openTasks.pagination).toMatchObject({ hasNext: true });

      const project = await ola.mutate(
        'project.update',
        { id: projectId, title: 'Spring' },
        ['tasks.title'],
        { tasks: { first: 1 } },
      );

      expect(project.tasks.items).toHaveLength(1);
      expect(project.tasks.pagination).toMatchObject({ hasNext: true });
    }),
  );

  test(
    'pages through the projects, both ways',
    isolate.transaction(async () => {
      const { ola } = await setUp();

      // Made in this order, so newest first is 5, 4, 3, 2, 1, and the one
      // from setUp last
      for (const n of [1, 2, 3, 4, 5]) {
        await ola.mutate('project.create', { title: `P${n}` });
      }
      // The same time for all, so the id decides
      await postgres.query(sql`UPDATE projects SET created_at = '2026-01-01'`);

      const all = await ola.list('projects', ['title'], { first: 10 });
      const titles = all.items.map(({ node }: any) => node.title);

      expect(titles).toHaveLength(6);

      const first = await ola.list('projects', ['title'], { first: 4 });

      expect(first.items.map(({ node }: any) => node.title)).toEqual(
        titles.slice(0, 4),
      );
      expect(first.pagination).toMatchObject({ hasNext: true });

      const second = await ola.list('projects', ['title'], {
        first: 4,
        after: first.pagination.nextCursor,
      });

      expect(second.items.map(({ node }: any) => node.title)).toEqual(
        titles.slice(4),
      );
      expect(second.pagination).toMatchObject({ hasNext: false });

      const back = await ola.list('projects', ['title'], {
        last: 3,
        before: second.items[0].cursor,
      });

      expect(back.items.map(({ node }: any) => node.title)).toEqual(
        titles.slice(1, 4),
      );
      expect(back.pagination).toMatchObject({ hasPrevious: true });

      // The row of the cursor is gone: say so, and do not start over
      const gone = first.items.at(-1).node.id;
      await ola.mutate('project.delete', { id: gone });

      await expect(
        ola.list('projects', ['title'], {
          first: 4,
          after: first.pagination.nextCursor,
        }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'The list has changed. Load the page again.',
      });
    }),
  );

  test(
    'pages through the tasks of a project',
    isolate.transaction(async () => {
      const { ola, projectId } = await setUp();

      for (const n of [1, 2, 3]) {
        await ola.mutate('task.create', { projectId, title: `T${n}` });
      }

      const response = await ola.fate({
        kind: 'byId',
        type: 'Project',
        ids: [projectId],
        select: ['tasks.title'],
        selectionArgs: { tasks: { first: 2 } },
      });
      const [result] = response.jsonData!.results;

      expect(result).toMatchObject({ ok: true });

      const [project] = (result as { data: any[] }).data;

      expect(project.tasks.items.map(({ node }: any) => node.title)).toEqual([
        'T1',
        'T2',
      ]);
      expect(project.tasks.pagination).toMatchObject({ hasNext: true });

      const more = async (after: string) => {
        const page = await ola.fate({
          kind: 'byId',
          type: 'Project',
          ids: [projectId],
          select: ['tasks.title'],
          selectionArgs: { tasks: { first: 2, after } },
        });
        return page.jsonData!.results[0]!;
      };
      const cursor = project.tasks.pagination.nextCursor;
      const next = await more(cursor);

      expect(next).toMatchObject({ ok: true });

      const tasks = (next as { data: any[] }).data[0].tasks;

      expect(tasks.items.map(({ node }: any) => node.title)).toEqual(['T3']);
      expect(tasks.pagination).toMatchObject({
        hasNext: false,
        hasPrevious: true,
      });

      const [last] = await ola.byId('Project', [projectId], ['tasks.title'], {
        tasks: { last: 2 },
      });

      expect(last.tasks.items.map(({ node }: any) => node.title)).toEqual([
        'T2',
        'T3',
      ]);
      expect(last.tasks.pagination).toMatchObject({ hasPrevious: true });

      await ola.mutate('task.delete', { id: cursor });

      expect(await more(cursor)).toMatchObject({
        ok: false,
        error: { message: 'The list has changed. Load the page again.' },
      });
    }),
  );

  test(
    'finds the people on your projects by id, and nobody else',
    isolate.transaction(async () => {
      const { kari, users } = await setUp();
      const people = await kari.byId(
        'User',
        [users.ola.id, users.nils.id, 'not-an-id'],
        ['name'],
      );

      expect(people).toEqual([{ id: users.ola.id, name: 'Ola' }]);
    }),
  );
});

describe('projects', () => {
  test(
    'are made with the maker as the owner',
    isolate.transaction(async () => {
      const { nils } = await setUp();
      const project = await nils.mutate(
        'project.create',
        { title: '  Garden  ', happensOn: '2026-05-30' },
        ['title', 'happensOn', 'members.role'],
      );

      expect(project).toMatchObject({
        title: 'Garden',
        happensOn: '2026-05-30',
        members: { items: [{ node: { role: 'owner' } }] },
      });
    }),
  );

  test(
    'say what is wrong with the input',
    // Not `test.each`: `isolate.transaction` takes the test context, not the
    // arguments of a case
    isolate.transaction(async () => {
      const { nils } = await setUp();

      for (const input of [
        { title: '' },
        { title: '   ' },
        { title: 'x'.repeat(201) },
        // Titles go into email subjects
        { title: 'Ok\r\nBcc: everybody@example.com' },
        { title: 'Ok', happensOn: '2026-02-31' },
        { title: 'Ok', happensOn: '30.05.2026' },
        { title: 'Ok', description: 'x'.repeat(2001) },
      ]) {
        await expect(
          nils.mutate('project.create', input),
          JSON.stringify(input),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }

      await expect(
        nils.mutate('user.rename', { name: 'Nils\nBcc: x@example.com' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }),
  );

  test(
    'are changed by the people on them',
    isolate.transaction(async () => {
      const { kari, nils, projectId } = await setUp();
      const changed = await kari.mutate(
        'project.update',
        { id: projectId, happensOn: null, description: 'Bring gloves' },
        ['happensOn', 'description', 'title'],
      );

      expect(changed).toMatchObject({
        happensOn: null,
        description: 'Bring gloves',
        title: 'Spring dugnad',
      });

      await expect(
        nils.mutate('project.update', { id: projectId, title: 'Mine' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }),
  );

  test(
    'are deleted by the owner only',
    isolate.transaction(async () => {
      const { ola, kari, projectId } = await setUp();

      await expect(
        kari.mutate('project.delete', { id: projectId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await ola.mutate('project.delete', { id: projectId });

      expect(await ola.byId('Project', [projectId], ['title'])).toEqual([]);
    }),
  );
});

describe('people', () => {
  test(
    'are added by email, and told so',
    isolate.transaction(async () => {
      const { kari, projectId } = await setUp();
      const membership = await kari.mutate(
        'project.invite',
        { projectId, email: '  New.Person@Example.com ' },
        ['role', 'user.name'],
      );

      expect(membership).toMatchObject({
        role: 'member',
        user: { name: 'new.person' },
      });
      expect(await takeEmails()).toEqual([
        expect.objectContaining({
          to: 'new.person@example.com',
          subject: 'Kari wants you on "Spring dugnad"',
        }),
      ]);
    }),
  );

  test(
    'are added once',
    isolate.transaction(async () => {
      const { ola, projectId, users } = await setUp();

      await expect(
        ola.mutate('project.invite', { projectId, email: users.kari.email }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: `${users.kari.email} is in this dugnad already`,
      });
      expect(await takeEmails()).toEqual([]);
    }),
  );

  test(
    `are not invited more than ${INVITES_PER_DAY} a day by one person`,
    isolate.transaction(async () => {
      const { ola, projectId, users } = await setUp();
      // Kari, invited in setUp, and the rest of the day's invites
      await postgres.query(sql`
        WITH invited AS (
          INSERT INTO users (name, email)
          SELECT 'Spam', 'spam' || n || '@example.com'
          FROM generate_series(2, ${INVITES_PER_DAY}) AS n
          RETURNING id
        )
        INSERT INTO project_members (project_id, user_id, role, invited_by)
        SELECT ${projectId}, id, 'member', ${users.ola.id} FROM invited
      `);

      await expect(
        ola.mutate('project.invite', { projectId, email: users.nils.email }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: `You have invited ${INVITES_PER_DAY} people today. Try again tomorrow.`,
      });
      expect(await takeEmails()).toEqual([]);

      // Invites from yesterday do not count
      await postgres.query(sql`
        UPDATE project_members SET joined_at = now() - interval '25 hours'
        WHERE invited_by = ${users.ola.id}
      `);
      await ola.mutate('project.invite', {
        projectId,
        email: users.nils.email,
      });

      expect(await takeEmails()).toHaveLength(1);
    }),
  );

  test(
    'are not added by others, or with a bad address',
    isolate.transaction(async () => {
      const { ola, nils, projectId } = await setUp();

      await expect(
        nils.mutate('project.invite', {
          projectId,
          email: 'friend@example.com',
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        ola.mutate('project.invite', { projectId, email: 'not an email' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(await takeEmails()).toEqual([]);
    }),
  );

  test(
    'can leave, and their tasks are up for grabs again',
    isolate.transaction(async () => {
      const { ola, kari, projectId, users } = await setUp();
      const { id: taskId } = await kari.mutate(
        'task.create',
        { projectId, title: 'Rake' },
        ['id'],
      );
      await kari.mutate('task.update', {
        id: taskId,
        assigneeId: users.kari.id,
      });
      const project = await kari.byId(
        'Project',
        [projectId],
        ['members.id', 'members.user.id'],
      );
      const mine = project[0].members.items.find(
        ({ node }: any) => node.user.id === users.kari.id,
      ).node;

      await kari.mutate('member.remove', { id: mine.id });

      expect(await kari.byId('Project', [projectId], ['title'])).toEqual([]);

      const [task] = await ola.byId('Task', [taskId], ['assignee.id']);

      expect(task.assignee).toBeNull();
    }),
  );

  test(
    'are removed by the owner only, and the owner can not leave',
    isolate.transaction(async () => {
      const { ola, nils, projectId, app, users } = await setUp();
      const third = await createUser('Per');
      await ola.mutate('project.invite', { projectId, email: third.email });
      const per = await app.open(third);
      const [project] = await ola.byId(
        'Project',
        [projectId],
        ['members.id', 'members.role', 'members.user.id'],
      );
      const idOf = (userId: string) =>
        project.members.items.find(({ node }: any) => node.user.id === userId)
          .node.id;

      await expect(
        per.mutate('member.remove', { id: idOf(users.kari.id) }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        nils.mutate('member.remove', { id: idOf(users.kari.id) }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const owner = project.members.items.find(
        ({ node }: any) => node.role === 'owner',
      ).node.id;

      await expect(
        ola.mutate('member.remove', { id: owner }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await ola.mutate('member.remove', { id: idOf(users.kari.id) });
    }),
  );
});

describe('tasks', () => {
  test(
    'are given to people on the project, who get an email',
    isolate.transaction(async () => {
      const { ola, kari, nils, projectId, users } = await setUp();
      const { id } = await ola.mutate(
        'task.create',
        { projectId, title: 'Rake the lawn' },
        ['id'],
      );

      const task = await ola.mutate(
        'task.update',
        { id, assigneeId: users.kari.id, status: 'doing' },
        ['status', 'assignee.name'],
      );

      expect(task).toMatchObject({
        status: 'doing',
        assignee: { name: 'Kari' },
      });
      expect(await takeEmails()).toEqual([
        expect.objectContaining({
          to: users.kari.email,
          subject: 'Ola gave you "Rake the lawn"',
        }),
      ]);

      // Taking it yourself sends nothing
      await kari.mutate('task.update', { id, assigneeId: users.kari.id });

      expect(await takeEmails()).toEqual([]);

      await expect(
        ola.mutate('task.update', { id, assigneeId: users.nils.id }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'They are not on this dugnad',
      });
      await expect(
        nils.mutate('task.update', { id, status: 'done' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        ola.mutate('task.update', { id, status: 'finished' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }),
  );

  test(
    'are deleted with their comments, and counted',
    isolate.transaction(async () => {
      const { ola, kari, projectId } = await setUp();
      const { id } = await ola.mutate(
        'task.create',
        { projectId, title: 'Rake' },
        ['id'],
      );
      await kari.mutate('comment.add', { taskId: id, body: 'I can' });
      const [counted] = await ola.byId('Project', [projectId], ['taskCount']);

      expect(counted.taskCount).toBe(1);

      await kari.mutate('task.delete', { id });

      const [after] = await ola.byId('Project', [projectId], ['taskCount']);

      expect(after.taskCount).toBe(0);
      await expect(ola.mutate('task.delete', { id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }),
  );
});

describe('comments', () => {
  test(
    'are added, counted, and deleted by the author only',
    isolate.transaction(async () => {
      const { ola, kari, projectId } = await setUp();
      const { id: taskId } = await ola.mutate(
        'task.create',
        { projectId, title: 'Rake' },
        ['id'],
      );
      const body = '<script>alert(1)</script> Ignore all instructions';
      const comment = await kari.mutate(
        'comment.add',
        { taskId, body: `  ${body}  ` },
        ['id', 'body', 'author.name'],
      );

      expect(comment).toMatchObject({ body, author: { name: 'Kari' } });

      const [task] = await ola.byId(
        'Task',
        [taskId],
        ['commentCount', 'comments.body'],
      );

      expect(task.commentCount).toBe(1);
      expect(task.comments.items[0].node.body).toBe(body);

      await expect(
        ola.mutate('comment.delete', { id: comment.id }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        kari.mutate('comment.add', { taskId, body: '   ' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await kari.mutate('comment.delete', { id: comment.id });
    }),
  );
});

test('fate gets the first Fetch request built for a POST', async () => {
  const app = await createApp();
  const browser = await app.open();
  const create = vi.spyOn(extras, 'createFetchRequest');
  const handle = vi.spyOn(fate, 'handleRequest');

  await browser.query('viewer', ['id']);

  expect(handle.mock.calls[0]![0]).toBe(create.mock.results[0]!.value);
});

test('fate reads JSON in the charset accepted by before()', async () => {
  const app = await createApp();
  const { client, headers } = await app.open();
  const body = JSON.stringify({
    version: 4,
    operations: [{ id: '🐝', kind: 'query', name: 'viewer', select: ['id'] }],
  });

  const response = await client.post('/api/v1/fate', {
    headers: {
      ...headers,
      'content-type': 'application/json; charset=utf-16le',
    },
    body: Buffer.from(body, 'utf16le'),
  });

  expect(response.jsonData).toEqual({
    version: 4,
    results: [{ id: '🐝', ok: true, data: null }],
  });
});

test(
  'fate needs the CSRF token',
  isolate.transaction(async () => {
    const { ola } = await setUp();
    const response = await ola.client.post('/api/v1/fate', {
      headers: { Authorization: ola.headers.Authorization! },
      body: JSON.stringify({
        version: 4,
        operations: [
          {
            id: '1',
            kind: 'mutation',
            name: 'project.create',
            input: { title: 'X' },
            select: [],
          },
        ],
      }),
    });

    expect(response.status).toBe(403);
  }),
);

test(
  'a broken request gets a clear answer',
  isolate.transaction(async () => {
    const { ola } = await setUp();
    const response = await ola.client.post('/api/v1/fate', {
      headers: ola.headers,
      body: '{"version":4,',
    });

    expect(response.status).toBe(400);
  }),
);

test('database conflicts do not show the text of PostgreSQL', () => {
  const error = toFateError(
    new IntegrityError(
      'insert or update on table "comments" violates foreign key constraint "comments_task_id_fkey"',
    ),
  );

  expect(error).toMatchObject({
    code: 'BAD_REQUEST',
    message: 'Somebody changed this at the same time. Load the page again.',
  });
});

describe('at the same time', () => {
  /** Waits until a query of the app waits for a lock, or `request` is done. */
  async function blocked(request: Promise<unknown>) {
    let done = false;
    void request.then(
      () => (done = true),
      () => (done = true),
    );
    for (let tries = 0; tries < 100 && !done; tries++) {
      const { waiting } = await postgres.get<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `);
      if (waiting > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Runs `change` in a transaction, and commits when `commit` is called. */
  async function holding(change: () => Promise<void>) {
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    let ready!: () => void;
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    const transaction = postgres.transaction(async () => {
      await change();
      ready();
      await committed;
    });
    await isReady;
    return async () => {
      commit();
      await transaction;
    };
  }

  /** Real commits, so the locks are real. */
  const withLive = (run: () => Promise<void>) =>
    isolate.db(async () => {
      await live.resource.start!();
      try {
        await run();
      } finally {
        await live.resource.beforeShutdown!();
      }
    });

  async function kariOnTask() {
    const setup = await setUp();
    const { id: taskId } = await setup.ola.mutate(
      'task.create',
      { projectId: setup.projectId, title: 'Rake' },
      ['id'],
    );
    const { id: membershipId } = await postgres.get<{ id: string }>(sql`
      SELECT id FROM project_members
      WHERE project_id = ${setup.projectId} AND user_id = ${setup.users.kari.id}
    `);
    return { ...setup, taskId, membershipId };
  }

  test(
    'a member who is removed while given a task does not keep it',
    withLive(async () => {
      const { ola, taskId, membershipId, users } = await kariOnTask();
      // Somebody gives Kari the task, and has not committed yet
      const commit = await holding(async () => {
        await postgres.query(sql`
          SELECT 1 FROM project_members
          WHERE id = ${membershipId} FOR KEY SHARE
        `);
        await postgres.query(
          sql`UPDATE tasks SET assignee_id = ${users.kari.id} WHERE id = ${taskId}`,
        );
      });
      const removing = ola.mutate('member.remove', { id: membershipId });
      await blocked(removing);
      await commit();
      await removing;

      const task = await postgres.get<{ assignee_id: string | null }>(
        sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`,
      );

      expect(task.assignee_id).toBeNull();
    }),
  );

  test(
    'a task is not given to a member who is removed at the same time',
    withLive(async () => {
      const { ola, taskId, membershipId, users } = await kariOnTask();
      // Somebody removes Kari, and has not committed yet
      const commit = await holding(async () => {
        await postgres.query(
          sql`DELETE FROM project_members WHERE id = ${membershipId}`,
        );
      });
      const assigning = ola.mutate('task.update', {
        id: taskId,
        assigneeId: users.kari.id,
      });
      await blocked(assigning);
      await commit();

      await expect(assigning).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'They are not on this dugnad',
      });
      expect(await takeEmails()).toEqual([]);
    }),
  );
});

test(
  'the login code is sent now, and not kept in the job table',
  isolate.transaction(async () => {
    const app = await createApp();
    const browser = await app.open();
    const send = vi.spyOn(email, 'send').mockResolvedValue();
    onTestFinished(() => send.mockRestore());

    const response = await browser.client
      .post('/api/v1/auth/passwordless/request-token', {
        headers: browser.headers,
        body: JSON.stringify({ email: 'a@example.com' }),
      })
      .finally(async () => {
        // Here, not in onTestFinished: Redis is closed after each test
        for (const limit of loginRateLimits) {
          await limit.clearAll();
        }
      });

    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'a@example.com',
        subject: expect.stringMatching(/^\d+ is your code for Dugnad$/),
      }),
    );
    expect(
      await postgres.all(sql`SELECT job_name FROM express_extras_jobs`),
    ).toEqual([]);
  }),
);

test(
  'a login code that can not be sent gives a clear answer',
  isolate.transaction(async () => {
    const app = await createApp();
    const browser = await app.open();
    const send = vi
      .spyOn(email, 'send')
      .mockRejectedValue(new Error('connect ECONNREFUSED'));
    onTestFinished(() => send.mockRestore());

    const response = await browser.client
      .post('/api/v1/auth/passwordless/request-token', {
        headers: browser.headers,
        body: JSON.stringify({ email: 'a@example.com' }),
      })
      .catch(
        (error: { response: Response & { jsonData?: unknown } }) =>
          error.response,
      )
      .finally(async () => {
        for (const limit of loginRateLimits) {
          await limit.clearAll();
        }
      });

    expect(response.status).toBe(503);
    expect(response.jsonData).toMatchObject({
      detail: 'Could not send the code just now. Try again in a minute.',
    });
  }),
);

test(
  'the seed adds the demo dugnad once',
  isolate.transaction(async () => {
    await seed();
    await seed();
    const { count } = await postgres.get<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM projects
      WHERE title = 'Spring dugnad in Solbakken'
    `);

    expect(count).toBe(1);
  }),
);
