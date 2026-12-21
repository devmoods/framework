import { createPostgres, sql, type Postgres } from '@devmoods/postgres';
import {
  count,
  createFateServer,
  dataView,
  list,
  memo,
} from '@nkzw/fate/server';
import { inject } from 'vitest';

import {
  createPostgresSources,
  type PostgresSourcesOptions,
} from '../source.js';

/* oxlint-disable typescript/consistent-type-definitions */
// fate wants `Record<string, unknown>`, and an interface is not one
export type UserRow = { id: string; name: string; email: string };
export type CommentRow = {
  id: string;
  body: string;
  createdAt: string;
  authorId: string | null;
  author: UserRow | null;
};
export type TaskRow = {
  id: string;
  title: string;
  status: string;
  dueOn: string | null;
  createdAt: string;
  assignee: UserRow | null;
  comments: CommentRow[];
};
export type MemberRow = { id: string; role: string; user: UserRow };
export type ProjectRow = {
  id: string;
  title: string;
  createdAt: string;
  tasks: TaskRow[];
  openTasks: TaskRow[];
  members: MemberRow[];
};
export type LabelRow = { id: string; name: string };
/* oxlint-enable typescript/consistent-type-definitions */

export interface Context {
  userId: string | null;
}

export const userView = dataView<UserRow>('User')({
  id: true,
  name: true,
  // Only for the user themselves
  email: memo({
    authorize: {
      check: ({ id }: Pick<UserRow, 'id'>, ctx?: Context) => ctx?.userId === id,
    },
    select: { email: true },
    resolve: (_user: UserRow, { email }): string | null => email,
  }),
});

export const commentView = dataView<CommentRow>('Comment')({
  id: true,
  body: true,
  createdAt: true,
  author: userView,
  // Reads the relation, with its scope
  byline: memo({
    select: { author: { name: true } },
    resolve: (_comment: CommentRow, { author }) =>
      `by ${author?.name ?? 'somebody'}`,
  }),
  // Reads `authorId`, but does not send it
  editable: memo({
    authorize: {
      select: { authorId: true },
      check: ({ authorId }, ctx?: Context) => authorId === ctx?.userId,
    },
    resolve: () => true,
  }),
});

export const taskView = dataView<TaskRow>('Task')({
  id: true,
  title: true,
  status: true,
  dueOn: true,
  createdAt: true,
  assignee: userView,
  comments: list(commentView, { orderBy: { createdAt: 'asc' } }),
  commentCount: memo({
    select: { comments: count('comments') },
    resolve: (_task: TaskRow, { comments }) => comments,
  }),
});

export const memberView = dataView<MemberRow>('Membership')({
  id: true,
  role: true,
  user: userView,
});

export const projectView = dataView<ProjectRow>('Project')({
  id: true,
  title: true,
  createdAt: true,
  tasks: list(taskView, { orderBy: [{ createdAt: 'asc' }] }),
  openTasks: list(taskView),
  members: list(memberView),
  kind: memo({ resolve: () => 'project' }),
  taskCount: memo({
    select: { tasks: count('tasks') },
    resolve: (_project: ProjectRow, { tasks }) => tasks,
  }),
  doneCount: memo({
    select: { done: count('openTasks', { where: { status: 'done' } }) },
    resolve: (_project: ProjectRow, { done }) => done,
  }),
});

export const labelView = dataView<LabelRow>('Label')({ id: true, name: true });

const myProjects = (ctx: Context) =>
  sql`SELECT project_id FROM project_members WHERE user_id = ${ctx.userId}`;

export function tables(): PostgresSourcesOptions<Context>['tables'] {
  return {
    users: {
      view: userView,
      scope: (ctx) => sql`
        t.id = ${ctx.userId} OR t.id IN (
          SELECT user_id FROM project_members WHERE project_id IN (${myProjects(ctx)})
        )
      `,
    },
    projects: {
      view: projectView,
      columns: { createdAt: 'created_at' },
      relations: {
        tasks: { kind: 'many', foreignKey: 'projectId' },
        openTasks: {
          kind: 'many',
          foreignKey: 'projectId',
          orderBy: [{ title: 'desc' }],
          where: sql`t.status <> 'archived'`,
        },
        members: { kind: 'many', foreignKey: 'projectId' },
      },
      scope: (ctx) => sql`t.id IN (${myProjects(ctx)})`,
    },
    members: {
      view: memberView,
      table: 'project_members',
      columns: { projectId: 'project_id', userId: 'user_id' },
      relations: { user: { kind: 'one', localKey: 'userId' } },
      scope: (ctx) => sql`t.project_id IN (${myProjects(ctx)})`,
    },
    tasks: {
      view: taskView,
      columns: {
        projectId: 'project_id',
        assigneeId: 'assignee_id',
        dueOn: 'due_on',
        createdAt: 'created_at',
      },
      relations: {
        assignee: { kind: 'one', localKey: 'assigneeId' },
        comments: { kind: 'many', foreignKey: 'taskId' },
      },
      scope: (ctx) => sql`t.project_id IN (${myProjects(ctx)})`,
    },
    comments: {
      view: commentView,
      table: 'app.comments',
      columns: {
        taskId: 'task_id',
        authorId: 'author_id',
        createdAt: 'created_at',
      },
      relations: { author: { kind: 'one', localKey: 'authorId' } },
      scope: (ctx) => sql`
        t.task_id IN (SELECT id FROM tasks WHERE project_id IN (${myProjects(ctx)}))
      `,
    },
    labels: {
      view: labelView,
      // Everybody may read the labels
      scope: null,
      isId: (id) => /^\d+$/.test(id),
    },
  };
}

export const createTestPostgres = () =>
  createPostgres({ url: inject('connectionString') });

export function createSources(
  postgres: Postgres,
  options: Partial<PostgresSourcesOptions<Context>> = {},
) {
  return createPostgresSources<Context>({
    postgres,
    tables: tables(),
    ...options,
  });
}

export const Root = {
  projects: list(projectView, { orderBy: [{ createdAt: 'desc' }] }),
  labels: list(labelView),
};

export interface FateOperation {
  kind: 'byId' | 'list' | 'query' | 'mutation';
  name?: string;
  type?: string;
  ids?: string[];
  /** The arguments of the root, for a list or a query. */
  args?: Record<string, unknown>;
  select?: string[];
  /** The arguments of fields, by path, like `{ tasks: { first: 2 } }`. */
  selectionArgs?: Record<string, Record<string, unknown>>;
}

export type FateResult =
  | { id: string; ok: true; data: any }
  | { id: string; ok: false; error: { code: string; message: string } };

/** A fate server on the sources, and a client for one user. */
export function createServer(
  sources: ReturnType<typeof createSources>,
  { maxPageSize }: { maxPageSize?: number } = {},
) {
  const fate = createFateServer({
    context: ({ request }): Context => ({
      userId: request.headers.get('x-user'),
    }),
    live: false,
    maxPageSize,
    roots: Root,
    sources,
  });

  return (userId: string | null) => {
    const send = async (operation: FateOperation): Promise<FateResult> => {
      const response = await fate.handleRequest(
        new Request('http://localhost/fate', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(userId ? { 'x-user': userId } : {}),
          },
          body: JSON.stringify({
            version: 4,
            operations: [{ select: [], ...operation, id: '1' }],
          }),
        }),
      );
      const body = (await response.json()) as { results: FateResult[] };
      return body.results[0]!;
    };

    const one = async (operation: FateOperation) => {
      const result = await send(operation);
      if (!result.ok) {
        throw Object.assign(new Error(result.error.message), result.error);
      }
      return result.data;
    };
    return {
      send,
      list: (name: string, select: string[], args?: Record<string, unknown>) =>
        one({ kind: 'list', name, select, args }),
      byId: (
        type: string,
        ids: string[],
        select: string[],
        selectionArgs?: Record<string, Record<string, unknown>>,
      ) => one({ kind: 'byId', type, ids, select, selectionArgs }),
    };
  };
}

/** Ola owns a project with Kari, and Nils has one of his own. */
export async function seed(postgres: Postgres) {
  const user = (name: string) =>
    postgres.get<{ id: string }>(sql`
      INSERT INTO users (name, email) VALUES (${name}, ${`${name.toLowerCase()}@example.com`})
      RETURNING id
    `);
  const ola = (await user('Ola')).id;
  const kari = (await user('Kari')).id;
  const nils = (await user('Nils')).id;
  const project = async (title: string, members: string[]) => {
    const { id } = await postgres.get<{ id: string }>(
      sql`INSERT INTO projects (title) VALUES (${title}) RETURNING id`,
    );

    for (const [index, member] of members.entries()) {
      await postgres.query(sql`
        INSERT INTO project_members (project_id, user_id, role)
        VALUES (${id}, ${member}, ${index === 0 ? 'owner' : 'member'})
      `);
    }
    return id;
  };
  const spring = await project('Spring', [ola, kari]);
  const secret = await project('Secret', [nils]);
  const task = async (
    projectId: string,
    title: string,
    values: { status?: string; assigneeId?: string; dueOn?: string } = {},
  ) =>
    (
      await postgres.get<{ id: string }>(sql`
        INSERT INTO tasks (project_id, title, status, assignee_id, due_on)
        VALUES (${projectId}, ${title}, ${values.status ?? 'todo'},
          ${values.assigneeId ?? null}, ${values.dueOn ?? null})
        RETURNING id
      `)
    ).id;

  const comment = async (taskId: string, authorId: string, body: string) =>
    (
      await postgres.get<{ id: string }>(sql`
        INSERT INTO app.comments (task_id, author_id, body)
        VALUES (${taskId}, ${authorId}, ${body})
        RETURNING id
      `)
    ).id;
  return {
    users: { ola, kari, nils },
    projects: { spring, secret },
    task,
    comment,
  };
}

/** The values of `field` in the nodes of a connection. */
export const nodes = (connection: any, key = 'title') =>
  connection.items.map(({ node }: any) => node[key]);
