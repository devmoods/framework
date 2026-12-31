import { view } from 'react-fate';

import {
  type Comment,
  type Membership,
  type Project,
  type Task,
  type User,
  type Viewer,
} from '../fate/views.js';

/**
 * What the components read. Each component selects its own fields, and
 * fate puts them together into one request for the page. A view only sees
 * its own fields: spread a view to pass the ref on to the component that
 * reads it.
 */

export const UserView = view<User>()({ id: true, name: true });

/**
 * The name of a person, inline. Unlike a view, the fields of an inline
 * selection can be read by the view that has it.
 */
const person = { id: true, name: true } as const;

export const CommentView = view<Comment>()({
  id: true,
  body: true,
  createdAt: true,
  author: person,
});

export const TaskCardView = view<Task>()({
  id: true,
  title: true,
  status: true,
  commentCount: true,
  updatedAt: true,
  projectId: true,
  assignee: person,
});

export const CommentsView = {
  args: { first: 50 },
  items: { node: CommentView },
  live: { append: 'visible' },
} as const;

export const TaskDetailView = view<Task>()({
  id: true,
  title: true,
  status: true,
  updatedAt: true,
  assignee: person,
  notes: true,
  createdAt: true,
  comments: CommentsView,
});

export const MembershipView = view<Membership>()({
  id: true,
  role: true,
  user: person,
});

export const ProjectCardView = view<Project>()({
  id: true,
  title: true,
  description: true,
  happensOn: true,
  taskCount: true,
});

export const TaskStatusView = view<Task>()({ status: true });

export const TasksView = {
  args: { first: 200 },
  items: { node: { ...TaskCardView, ...TaskStatusView } },
  live: { append: 'visible' },
} as const;

export const MembersView = {
  // fate's types want `args` on a list
  args: { first: 100 },
  items: { node: MembershipView },
  live: { append: 'visible' },
} as const;

export const ProjectView = view<Project>()({
  id: true,
  title: true,
  description: true,
  happensOn: true,
  tasks: TasksView,
  members: MembersView,
});

export const ProjectsView = {
  args: { first: 50 },
  list: ProjectCardView,
} as const;

export const OpenTasksView = {
  args: { first: 50 },
  items: { node: TaskCardView },
} as const;

export const ViewerView = view<Viewer>()({
  id: true,
  name: true,
  email: true,
  openTasks: OpenTasksView,
});
