import { sql } from '@devmoods/postgres';
import { type SourceOrder } from '@nkzw/fate/server';

import { type Context } from './context.js';
import { toFateError } from './errors.js';
import { createPostgresSourceAdapter } from './postgresSource.js';
import {
  commentDataView,
  commentOrder,
  membershipDataView,
  projectDataView,
  taskDataView,
  taskOrder,
  userDataView,
  viewerDataView,
} from './views.js';

import { postgres } from '../api/setup.js';

/** `[{ createdAt: 'asc' }]` as fate's sources want it. */
const order = (
  entries: ReadonlyArray<Record<string, 'asc' | 'desc'>>,
): SourceOrder =>
  entries.flatMap((entry) =>
    Object.entries(entry).map(([field, direction]) => ({ field, direction })),
  );

/** The projects the viewer is on. Nobody's when logged out. */
const myProjects = (ctx: Context) =>
  sql`SELECT project_id FROM project_members WHERE user_id = ${ctx.user?.id ?? null}`;

const userColumns = { id: 'id', name: 'name', email: 'email' };

/** Yourself, and the people on your projects. */
const peopleYouKnow = (ctx: Context) => sql`
  t.id = ${ctx.user?.id ?? null}
  OR t.id IN (
    SELECT user_id FROM project_members
    WHERE project_id IN (${myProjects(ctx)})
  )
`;

/**
 * One entry per table, with who may read which rows. The scopes are on every
 * read, so a task in a project you are not on is not found, also not as a
 * relation or through a live view.
 */
export const sources = createPostgresSourceAdapter<Context>({
  postgres,
  mapError: toFateError,
  tables: [
    {
      view: userDataView,
      table: 'users',
      columns: userColumns,
      scope: peopleYouKnow,
    },
    {
      view: viewerDataView,
      table: 'users',
      columns: userColumns,
      relations: {
        openTasks: {
          kind: 'many',
          foreignKey: 'assigneeId',
          orderBy: order([{ updatedAt: 'desc' }, { id: 'desc' }]),
          where: sql`t.status <> 'done'`,
        },
      },
      // The same as for `User`, not only yourself. Both views are `User`,
      // and fate reads every `User` by id (live views too) with the one
      // that has the most fields, which is this one.
      scope: peopleYouKnow,
    },
    {
      view: projectDataView,
      table: 'projects',
      columns: {
        id: 'id',
        title: 'title',
        description: 'description',
        happensOn: 'happens_on',
        createdAt: 'created_at',
      },
      relations: {
        tasks: {
          kind: 'many',
          foreignKey: 'projectId',
          orderBy: order(taskOrder),
        },
        members: {
          kind: 'many',
          foreignKey: 'projectId',
          orderBy: order([{ joinedAt: 'asc' }, { id: 'asc' }]),
        },
      },
      scope: (ctx) => sql`t.id IN (${myProjects(ctx)})`,
    },
    {
      view: membershipDataView,
      table: 'project_members',
      columns: {
        id: 'id',
        projectId: 'project_id',
        userId: 'user_id',
        role: 'role',
        joinedAt: 'joined_at',
      },
      relations: { user: { kind: 'one', localKey: 'userId' } },
      scope: (ctx) => sql`t.project_id IN (${myProjects(ctx)})`,
    },
    {
      view: taskDataView,
      table: 'tasks',
      columns: {
        id: 'id',
        projectId: 'project_id',
        title: 'title',
        notes: 'notes',
        status: 'status',
        assigneeId: 'assignee_id',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      relations: {
        assignee: { kind: 'one', localKey: 'assigneeId' },
        comments: {
          kind: 'many',
          foreignKey: 'taskId',
          orderBy: order(commentOrder),
        },
      },
      scope: (ctx) => sql`t.project_id IN (${myProjects(ctx)})`,
    },
    {
      view: commentDataView,
      table: 'comments',
      columns: {
        id: 'id',
        taskId: 'task_id',
        authorId: 'author_id',
        body: 'body',
        createdAt: 'created_at',
      },
      relations: { author: { kind: 'one', localKey: 'authorId' } },
      scope: (ctx) => sql`
        t.task_id IN (
          SELECT id FROM tasks WHERE project_id IN (${myProjects(ctx)})
        )
      `,
    },
  ],
});
