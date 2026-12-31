// The fate Vite plugin imports this module on its own, to make the client.
// express-extras reads the config when it is imported (`getLogger()` at the
// top of its modules), so the config must be loaded first.
// oxlint-disable-next-line import/order
import '../config.js';
import { config } from '@devmoods/config';
import { sql } from '@devmoods/postgres';
import {
  createFateServer,
  FateRequestError,
  resolveSourceById,
  resolveSourceByIds,
  type SourceDefinition,
  type SourceInput,
} from '@nkzw/fate/server';
import { type } from 'arktype';

import { type Context } from './context.js';
import { guard } from './errors.js';
import { live, publishTaskChanges } from './live.js';
import { sources } from './sources.js';
import {
  commentDataView,
  membershipDataView,
  projectDataView,
  Root,
  taskDataView,
  userDataView,
  viewerDataView,
} from './views.js';

import { auth } from '../api/auth.js';
import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';
import { getOrCreateUserByEmail, updateUserName } from '../api/users.js';
import { isDay } from '../shared/days.js';

/**
 * The fate server. The Vite plugin imports this module to make the typed
 * client, so it must not connect to anything when it is imported.
 */

// The generated client imports the types of the objects from here
export type {
  Comment,
  Membership,
  Project,
  Task,
  User,
  Viewer,
} from './views.js';

export {
  commentDataView,
  membershipDataView,
  projectDataView,
  Root,
  taskDataView,
  userDataView,
  viewerDataView,
};

const id = type('string.uuid');
/**
 * One line of text. Titles and names go into the subject of emails, where a
 * line break would start a new header.
 */
const line = (max: number) =>
  type('string.trim')
    .to(`1 <= string <= ${max}`)
    .narrow(
      (value, ctx) =>
        !Array.from(value).some((char) => char < ' ' || char === '\u007f') ||
        ctx.mustBe('one line'),
    );
const title = line(200);
const day = type('string').narrow(
  (value, ctx) => isDay(value) || ctx.mustBe('a day like 2026-05-30'),
);
const status = type("'todo' | 'doing' | 'done'");

function requireUser(ctx: Context) {
  if (!ctx.user) {
    throw new FateRequestError('UNAUTHORIZED', 'Log in first');
  }
  return ctx.user;
}

/** Invites one person may send in 24 hours, so nobody can send spam. */
export const INVITES_PER_DAY = 50;

/**
 * The role of the user on the project. Not found when not a member.
 *
 * Call it in the transaction of the write. It locks the membership until the
 * commit, so a member who is removed at the same time is removed after the
 * write, not before.
 */
async function requireRole(projectId: string, userId: string) {
  const member = await postgres.first<{ role: 'owner' | 'member' }>(sql`
    SELECT role FROM project_members
    WHERE project_id = ${projectId} AND user_id = ${userId}
    FOR KEY SHARE
  `);
  if (!member) {
    throw new FateRequestError('NOT_FOUND', 'There is no such project');
  }
  return member.role;
}

/** Call it in the transaction: the task is not deleted before the commit. */
async function projectOfTask(taskId: string) {
  const task = await postgres.first<{ project_id: string }>(
    sql`SELECT project_id FROM tasks WHERE id = ${taskId} FOR KEY SHARE`,
  );
  if (!task) {
    throw new FateRequestError('NOT_FOUND', 'There is no such task');
  }
  return task.project_id;
}

/**
 * The write in a transaction. The live events made in it are sent when it
 * commits, and the emails are saved with it.
 */
function write<T>(change: () => Promise<T>) {
  return postgres.transaction(change);
}

/**
 * The object as the client asked for it, read with the viewer's access.
 * `selectionArgs` has the arguments of the fields, like `first` of a list.
 */
function read(
  view: SourceDefinition['view'],
  ctx: Context,
  objectId: string,
  input: SourceInput,
) {
  return resolveSourceById({
    ctx,
    id: objectId,
    input,
    registry: sources.registry,
    source: sources.getSource(view),
  });
}

/**
 * fate gives the resolvers the context of `context()`, but the input is
 * `any`, and it does not export the type of a mutation. This gives them the
 * input of the schema.
 */
function mutation<
  Type extends string,
  Schema extends { infer: unknown; '~standard': unknown },
  Output,
>(definition: {
  type: Type;
  input: Schema;
  resolve: (options: {
    ctx: Context;
    input: Schema['infer'];
    select: Array<string>;
    selectionArgs?: SourceInput['selectionArgs'];
    mutationId?: string;
  }) => Promise<Output>;
}) {
  return definition;
}

function taskLink(projectId: string, taskId: string) {
  return `${config.PUBLIC_URL}/projects/${projectId}/tasks/${taskId}`;
}

// fate checks the subscriptions of one control POST together. Collect the
// task IDs until the next microtask, then use the same scoped read as canRead().
const pendingTasks = new WeakMap<
  Context,
  { ids: Set<string>; visible: Promise<Set<unknown>> }
>();

async function canReadTask(ctx: Context, taskId: string) {
  let batch = pendingTasks.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const visible = Promise.resolve().then(async () => {
      pendingTasks.delete(ctx);
      const rows = await resolveSourceByIds({
        ctx,
        ids: [...ids],
        input: { select: ['id'] },
        registry: sources.registry,
        source: sources.getSource(taskDataView),
      });
      return new Set(rows.map((row) => row.id));
    });
    batch = { ids, visible };
    pendingTasks.set(ctx, batch);
  }

  batch.ids.add(taskId);
  return (await batch.visible).has(taskId);
}

export const fate = createFateServer({
  context: ({
    adapterContext,
  }: {
    adapterContext?: DisposableStack;
  }): Context => {
    // `before({ auth })` has read the session for this request already
    return { user: auth.useCurrentUser() ?? null, liveRequest: adapterContext };
  },
  live: {
    bus: live.bus,
    // `null` refuses the stream with a 401
    session: ({ ctx }) =>
      ctx.user && ctx.liveRequest
        ? live.getStreamSession(ctx.user.id, ctx.liveRequest)
        : null,
    // Checked when a live view subscribes, and again when it reconnects.
    // The data of an event is read with the viewer's access anyway, but the
    // event itself tells that a row changed or was deleted.
    authorize({ canRead, ctx, topic }) {
      if (!ctx.user) {
        return false;
      }
      if (topic.kind === 'entity' && topic.type === 'Task') {
        return canReadTask(ctx, topic.id);
      }
      if (topic.kind === 'connection' && topic.procedure === 'Task.comments') {
        // The task and its list of comments share one access check.
        return (
          typeof topic.args.id === 'string' && canReadTask(ctx, topic.args.id)
        );
      }
      if (topic.kind === 'connection' && topic.procedure === 'User.openTasks') {
        return topic.args.id === ctx.user.id;
      }
      // An object, or a list of the object (`Project.tasks` of the project),
      // that the viewer can read. Root lists have no owner, and are refused.
      // So are broadcasts to all lists of a kind: the app sends none.
      return topic.kind !== 'global' && canRead();
    },
  },
  roots: Root,
  sources,
  queries: {
    viewer: {
      type: 'User',
      // `input` has the arguments of the fields too, like `first` of
      // `openTasks`
      resolve: ({ ctx, input }: { ctx: Context; input: SourceInput }) =>
        guard(async () =>
          ctx.user ? read(viewerDataView, ctx, ctx.user.id, input) : null,
        ),
    },
  },
  mutations: {
    'user.rename': mutation({
      type: 'User',
      input: type({ name: line(60) }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          await write(async () => {
            await updateUserName(user.id, input.name);
            live.bus.update('User', user.id, { changed: ['name'] });
          });
          return read(userDataView, ctx, user.id, { select, selectionArgs });
        }),
    }),

    'project.create': mutation({
      type: 'Project',
      input: type({
        title,
        'description?': '0 <= string <= 2000',
        'happensOn?': day.or('null'),
      }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const project = await write(async () => {
            const created = await postgres.get<{ id: string }>(sql`
              INSERT INTO projects ${sql.spreadInsert({
                title: input.title,
                description: input.description ?? '',
                happens_on: input.happensOn ?? null,
                created_by: user.id,
              })}
              RETURNING id
            `);
            await postgres.query(sql`
              INSERT INTO project_members ${sql.spreadInsert({
                project_id: created.id,
                user_id: user.id,
                role: 'owner',
              })}
            `);
            return created;
          });
          return read(projectDataView, ctx, project.id, {
            select,
            selectionArgs,
          });
        }),
    }),

    'project.update': mutation({
      type: 'Project',
      input: type({
        id,
        'title?': title,
        'description?': '0 <= string <= 2000',
        'happensOn?': day.or('null'),
      }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const changes = {
            title: input.title,
            description: input.description,
            happens_on: input.happensOn,
          };
          const changed = Object.entries({
            title: input.title,
            description: input.description,
            happensOn: input.happensOn,
          })
            .filter(([, value]) => value !== undefined)
            .map(([field]) => field);
          await write(async () => {
            await requireRole(input.id, user.id);
            if (changed.length > 0) {
              await postgres.query(sql`
                UPDATE projects
                SET ${sql.spreadUpdate(changes)}, updated_at = now()
                WHERE id = ${input.id}
              `);
              live.bus.update('Project', input.id, { changed });
            }
          });
          return read(projectDataView, ctx, input.id, {
            select,
            selectionArgs,
          });
        }),
    }),

    'project.delete': mutation({
      type: 'Project',
      input: type({ id }),
      resolve: ({ ctx, input }) =>
        guard(async () => {
          const user = requireUser(ctx);
          await write(async () => {
            if ((await requireRole(input.id, user.id)) !== 'owner') {
              throw new FateRequestError(
                'FORBIDDEN',
                'Only the owner can delete the project',
              );
            }
            const tasks = await postgres.all<{ id: string }>(
              sql`SELECT id FROM tasks WHERE project_id = ${input.id}`,
            );
            await postgres.query(
              sql`DELETE FROM projects WHERE id = ${input.id}`,
            );
            live.bus.delete('Project', input.id);
            // An open task page of the project shows that it is gone
            publishTaskChanges(tasks, 'delete');
          });
          return { id: input.id };
        }),
    }),

    'project.invite': mutation({
      type: 'Membership',
      input: type({ projectId: id, email: 'string' }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const membership = await write(async () => {
            await requireRole(input.projectId, user.id);
            // One invite of this user at a time, so the count is right
            await postgres.query(
              sql`SELECT pg_advisory_xact_lock(hashtext(${`invite:${user.id}`}))`,
            );
            const { sent } = await postgres.get<{ sent: number }>(sql`
              SELECT count(*)::int AS sent FROM project_members
              WHERE invited_by = ${user.id}
                AND joined_at > now() - interval '1 day'
            `);
            if (sent >= INVITES_PER_DAY) {
              throw new FateRequestError(
                'BAD_REQUEST',
                `You have invited ${INVITES_PER_DAY} people today. Try again tomorrow.`,
                { status: 429 },
              );
            }
            // In the transaction: no user is left behind if this fails
            const invited = await getOrCreateUserByEmail(input.email);
            if (!invited) {
              throw new FateRequestError(
                'VALIDATION_ERROR',
                'That is not an email address',
              );
            }
            const project = await postgres.get<{ title: string }>(
              sql`SELECT title FROM projects WHERE id = ${input.projectId}`,
            );
            const row = await postgres.get<{
              id: string;
              created: boolean;
            }>(sql`
              INSERT INTO project_members ${sql.spreadInsert({
                project_id: input.projectId,
                user_id: invited.id,
                role: 'member',
                invited_by: user.id,
              })}
              -- Changes nothing, but returns the row that is there
              ON CONFLICT (project_id, user_id) DO UPDATE SET role = project_members.role
              RETURNING id, (xmax = 0) AS created
            `);
            if (!row.created) {
              // fate has no CONFLICT code. The status says it.
              throw new FateRequestError(
                'BAD_REQUEST',
                `${invited.email} is in this dugnad already`,
                { status: 409 },
              );
            }
            await sendEmailJob.delay({
              to: invited.email,
              subject: `${user.name} wants you on "${project.title}"`,
              message: `${user.name} added you to the dugnad "${project.title}" in Dugnad.

Log in with this email address to see it:
${config.PUBLIC_URL}/projects/${input.projectId}
`,
            });
            live.bus
              .connection('Project.members', { id: input.projectId })
              .appendNode('Membership', row.id);
            return row;
          });
          return read(membershipDataView, ctx, membership.id, {
            select,
            selectionArgs,
          });
        }),
    }),

    'member.remove': mutation({
      type: 'Membership',
      input: type({ id }),
      resolve: ({ ctx, input }) =>
        guard(async () => {
          const user = requireUser(ctx);
          await write(async () => {
            const membership = await postgres.first<{
              project_id: string;
              user_id: string;
              role: string;
            }>(
              sql`SELECT project_id, user_id, role FROM project_members WHERE id = ${input.id}`,
            );
            if (!membership) {
              throw new FateRequestError(
                'NOT_FOUND',
                'There is no such member',
              );
            }
            const role = await requireRole(membership.project_id, user.id);
            if (membership.user_id !== user.id && role !== 'owner') {
              throw new FateRequestError(
                'FORBIDDEN',
                'Only the owner can remove others',
              );
            }
            if (membership.role === 'owner') {
              throw new FateRequestError(
                'BAD_REQUEST',
                'The owner can not leave. Delete the project instead.',
              );
            }
            // Delete first: it waits for writes that have checked that they
            // are a member (`requireRole`), so the update below sees a task
            // they were given at the same time.
            await postgres.query(
              sql`DELETE FROM project_members WHERE id = ${input.id}`,
            );
            // Their tasks are up for grabs again
            const tasks = await postgres.all<{ id: string }>(sql`
              UPDATE tasks
              SET assignee_id = NULL, updated_at = now()
              WHERE project_id = ${membership.project_id}
                AND assignee_id = ${membership.user_id}
              RETURNING id
            `);

            publishTaskChanges(tasks, 'unassign');
            live.bus
              .connection('Project.members', { id: membership.project_id })
              .deleteEdge('Membership', input.id);
          });
          return { id: input.id };
        }),
    }),

    'task.create': mutation({
      type: 'Task',
      input: type({
        projectId: id,
        title,
        'notes?': '0 <= string <= 5000',
      }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const task = await write(async () => {
            await requireRole(input.projectId, user.id);
            const created = await postgres.get<{ id: string }>(sql`
              INSERT INTO tasks ${sql.spreadInsert({
                project_id: input.projectId,
                title: input.title,
                notes: input.notes ?? '',
                created_by: user.id,
              })}
              RETURNING id
            `);
            live.bus
              .connection('Project.tasks', { id: input.projectId })
              .appendNode('Task', created.id);
            live.bus.update('Project', input.projectId, {
              changed: ['taskCount'],
            });
            return created;
          });
          return read(taskDataView, ctx, task.id, { select, selectionArgs });
        }),
    }),

    'task.update': mutation({
      type: 'Task',
      input: type({
        id,
        'title?': title,
        'notes?': '0 <= string <= 5000',
        'status?': status,
        'assigneeId?': id.or('null'),
      }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const changes = {
            title: input.title,
            notes: input.notes,
            status: input.status,
            assignee_id: input.assigneeId,
          };
          const changed = Object.entries({
            title: input.title,
            notes: input.notes,
            status: input.status,
            assignee: input.assigneeId,
          })
            .filter(([, value]) => value !== undefined)
            .map(([field]) => field);
          await write(async () => {
            const projectId = await projectOfTask(input.id);
            await requireRole(projectId, user.id);
            if (input.assigneeId) {
              // Not found, as for a user who is not on the project
              await requireRole(projectId, input.assigneeId).catch(() => {
                throw new FateRequestError(
                  'VALIDATION_ERROR',
                  'They are not on this dugnad',
                );
              });
            }
            if (changed.length > 0) {
              const before = await postgres.get<{ assignee_id: string | null }>(
                sql`SELECT assignee_id FROM tasks WHERE id = ${input.id} FOR UPDATE`,
              );
              const task = await postgres.get<{ title: string }>(sql`
                UPDATE tasks
                SET ${sql.spreadUpdate(changes)},
                  updated_at = now()
                WHERE id = ${input.id}
                RETURNING title
              `);
              const assignee = input.assigneeId;
              if (
                assignee &&
                assignee !== before.assignee_id &&
                assignee !== user.id
              ) {
                const to = await postgres.get<{ email: string }>(
                  sql`SELECT email FROM users WHERE id = ${assignee}`,
                );
                await sendEmailJob.delay({
                  to: to.email,
                  subject: `${user.name} gave you "${task.title}"`,
                  message: `${user.name} thinks you are the one for "${task.title}".

${taskLink(projectId, input.id)}
`,
                });
              }
              live.bus.update('Task', input.id, {
                changed: [...changed, 'updatedAt'],
              });
              if (
                input.status !== undefined ||
                input.assigneeId !== undefined
              ) {
                // "My tasks" of the old and the new assignee
                for (const userId of new Set(
                  [before.assignee_id, assignee].filter(Boolean),
                )) {
                  live.bus
                    .connection('User.openTasks', { id: userId })
                    .invalidate();
                }
              }
            }
          });
          return read(taskDataView, ctx, input.id, { select, selectionArgs });
        }),
    }),

    'task.delete': mutation({
      type: 'Task',
      input: type({ id }),
      resolve: ({ ctx, input }) =>
        guard(async () => {
          const user = requireUser(ctx);
          await write(async () => {
            const projectId = await projectOfTask(input.id);
            await requireRole(projectId, user.id);
            await postgres.query(sql`DELETE FROM tasks WHERE id = ${input.id}`);
            live.bus.delete('Task', input.id);
            live.bus.update('Project', projectId, { changed: ['taskCount'] });
          });
          return { id: input.id };
        }),
    }),

    'comment.add': mutation({
      type: 'Comment',
      input: type({
        taskId: id,
        body: type('string.trim').to('1 <= string <= 5000'),
      }),
      resolve: ({ ctx, input, select, selectionArgs }) =>
        guard(async () => {
          const user = requireUser(ctx);
          const comment = await write(async () => {
            await requireRole(await projectOfTask(input.taskId), user.id);
            const created = await postgres.get<{ id: string }>(sql`
              INSERT INTO comments ${sql.spreadInsert({
                task_id: input.taskId,
                author_id: user.id,
                body: input.body,
              })}
              RETURNING id
            `);
            live.bus
              .connection('Task.comments', { id: input.taskId })
              .appendNode('Comment', created.id);
            live.bus.update('Task', input.taskId, {
              changed: ['commentCount'],
            });
            return created;
          });
          return read(commentDataView, ctx, comment.id, {
            select,
            selectionArgs,
          });
        }),
    }),

    'comment.delete': mutation({
      type: 'Comment',
      input: type({ id }),
      resolve: ({ ctx, input }) =>
        guard(async () => {
          const user = requireUser(ctx);
          await write(async () => {
            const comment = await postgres.first<{
              task_id: string;
              author_id: string | null;
            }>(
              sql`SELECT task_id, author_id FROM comments WHERE id = ${input.id}`,
            );
            if (!comment) {
              throw new FateRequestError(
                'NOT_FOUND',
                'There is no such comment',
              );
            }
            await requireRole(await projectOfTask(comment.task_id), user.id);
            if (comment.author_id !== user.id) {
              throw new FateRequestError(
                'FORBIDDEN',
                'You can only delete your own comments',
              );
            }
            await postgres.query(
              sql`DELETE FROM comments WHERE id = ${input.id}`,
            );
            live.bus.delete('Comment', input.id);
            live.bus.update('Task', comment.task_id, {
              changed: ['commentCount'],
            });
          });
          return { id: input.id };
        }),
    }),
  },
});
