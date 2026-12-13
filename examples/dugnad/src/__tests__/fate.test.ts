import { sql } from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createApp, createProject, createUser } from './utils.js';

import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    sendEmailJob: { ...original.sendEmailJob, delay: vi.fn() },
  };
});

const isolate = testIsolation(postgres);

const sentEmails = () =>
  vi.mocked(sendEmailJob.delay).mock.calls.map(([email]) => email!);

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
  vi.mocked(sendEmailJob.delay).mockClear();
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
        args: { tasks: { first: 2 } },
      });
      const [result] = response.jsonData!.results;
      expect(result).toMatchObject({ ok: true });
      const [project] = (result as { data: any[] }).data;

      expect(project.tasks.items.map(({ node }: any) => node.title)).toEqual([
        'T1',
        'T2',
      ]);
      expect(project.tasks.pagination).toMatchObject({ hasNext: true });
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
        { title: 'Ok', happensOn: '2026-02-31' },
        { title: 'Ok', happensOn: '30.05.2026' },
        { title: 'Ok', description: 'x'.repeat(2001) },
      ]) {
        await expect(
          nils.mutate('project.create', input),
          JSON.stringify(input),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }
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
      expect(sentEmails()).toEqual([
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
      expect(sentEmails()).toEqual([]);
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
      expect(sentEmails()).toEqual([]);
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
      expect(sentEmails()).toEqual([
        expect.objectContaining({
          to: users.kari.email,
          subject: 'Ola gave you "Rake the lawn"',
        }),
      ]);

      // Taking it yourself sends nothing
      vi.mocked(sendEmailJob.delay).mockClear();
      await kari.mutate('task.update', { id, assigneeId: users.kari.id });
      expect(sentEmails()).toEqual([]);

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

test(
  'fate needs the CSRF token',
  isolate.transaction(async () => {
    const { ola } = await setUp();
    const response = await ola.client.post('/api/v1/fate', {
      headers: { Authorization: ola.headers.Authorization! },
      body: JSON.stringify({
        version: 1,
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
      body: '{"version":1,',
    });
    expect(response.status).toBe(400);
  }),
);
