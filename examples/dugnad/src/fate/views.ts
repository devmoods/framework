import { count, dataView, list, memo, type Entity } from '@nkzw/fate/server';

import { type Context } from './context.js';

/**
 * What the client may read. A client view can only select fields that are
 * here, and fate drops the others on the server too.
 *
 * The row types are what `postgresSource.ts` reads: the field names, not the
 * column names. Times are strings: node-postgres gives a `Date`, but fate
 * sends JSON, so the client gets an ISO string.
 *
 * They are types, not interfaces: fate wants `Record<string, unknown>`, and
 * an interface is not one.
 */
/* oxlint-disable typescript/consistent-type-definitions */

export type UserRow = { id: string; name: string; email: string };

export type ProjectRow = {
  id: string;
  title: string;
  description: string;
  happensOn: string | null;
  createdAt: string;
};

export type MembershipRow = {
  id: string;
  projectId: string;
  userId: string;
  role: 'owner' | 'member';
  joinedAt: string;
};

export type TaskStatus = 'todo' | 'doing' | 'done';

export type TaskRow = {
  id: string;
  projectId: string;
  title: string;
  notes: string;
  status: TaskStatus;
  assigneeId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CommentRow = {
  id: string;
  taskId: string;
  authorId: string | null;
  body: string;
  createdAt: string;
};
/* oxlint-enable typescript/consistent-type-definitions */

/*
 * What the data views are typed with: the row and its relations. fate takes
 * the type of a relation from here (like a Prisma type with `include`). A
 * relation that is not here becomes `never` on the client, with no error.
 */
type ViewerItem = UserRow & { openTasks: Array<TaskItem> };
type CommentItem = CommentRow & { author: UserRow | null };
type TaskItem = TaskRow & {
  assignee: UserRow | null;
  comments: Array<CommentItem>;
};
type MembershipItem = MembershipRow & { user: UserRow };
type ProjectItem = ProjectRow & {
  tasks: Array<TaskItem>;
  members: Array<MembershipItem>;
};

const userFields = {
  id: true,
  name: true,
  // Only for the user themselves. The others see `null`.
  email: memo({
    authorize: {
      check: ({ id }: Pick<UserRow, 'id'>, ctx?: Context) =>
        ctx?.user?.id === id,
    },
    select: { email: true },
    resolve: (_user: UserRow, { email }): string | null => email,
  }),
} as const;

export const userDataView = dataView<UserRow>('User')(userFields);

export const commentDataView = dataView<CommentItem>('Comment')({
  id: true,
  body: true,
  createdAt: true,
  author: userDataView,
});

export const commentOrder = [
  { createdAt: 'asc' },
  { id: 'asc' },
] as const satisfies Array<Record<string, 'asc' | 'desc'>>;

export const taskDataView = dataView<TaskItem>('Task')({
  id: true,
  title: true,
  notes: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  // For links from "My tasks" to the project
  projectId: true,
  assignee: userDataView,
  comments: list(commentDataView, { orderBy: [...commentOrder] }),
  commentCount: memo({
    select: { comments: count('comments') },
    resolve: (_task: TaskRow, { comments }) => comments,
  }),
});

export const taskOrder = [
  { createdAt: 'asc' },
  { id: 'asc' },
] as const satisfies Array<Record<string, 'asc' | 'desc'>>;

export const membershipDataView = dataView<MembershipItem>('Membership')({
  id: true,
  role: true,
  joinedAt: true,
  user: userDataView,
});

export const projectDataView = dataView<ProjectItem>('Project')({
  id: true,
  title: true,
  description: true,
  happensOn: true,
  createdAt: true,
  tasks: list(taskDataView, { orderBy: [...taskOrder] }),
  members: list(membershipDataView, { orderBy: [{ joinedAt: 'asc' }] }),
  taskCount: memo({
    select: { tasks: count('tasks') },
    resolve: (_project: ProjectRow, { tasks }) => tasks,
  }),
});

/** The viewer, with the tasks they have taken that are not done. */
export const viewerDataView = dataView<ViewerItem>('User')({
  // Not `...userDataView.fields`: fate's types lose the fields then
  ...userFields,
  openTasks: list(taskDataView, { orderBy: [{ updatedAt: 'desc' }] }),
});

export const Root = {
  projects: list(projectDataView, {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  }),
  viewer: viewerDataView,
};

/*
 * The types the client views are checked against. The relations are given
 * again, as entities: else they have no `__typename` and a client view of
 * them is `never`.
 */
export type User = Entity<typeof userDataView, 'User'>;
export type Comment = Entity<
  typeof commentDataView,
  'Comment',
  { author: User | null }
>;
export type Task = Entity<
  typeof taskDataView,
  'Task',
  { assignee: User | null; comments: Array<Comment> }
>;
export type Membership = Entity<
  typeof membershipDataView,
  'Membership',
  { user: User }
>;
export type Project = Entity<
  typeof projectDataView,
  'Project',
  { tasks: Array<Task>; members: Array<Membership> }
>;
export type Viewer = Entity<
  typeof viewerDataView,
  'User',
  { openTasks: Array<Task> }
>;
