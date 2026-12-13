-- A project is one dugnad: a day of shared work, with tasks people take.
-- The lists are ordered by these times. clock_timestamp(), not now(): now()
-- is the same for all rows made in one transaction, and then the random id
-- would decide the order.
CREATE TABLE projects (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(title) between 1 and 200),
  description text not null default '',
  -- Text and not date: node-postgres makes a date a Date at local midnight,
  -- which is the day before in a time zone west of the server.
  happens_on text check (happens_on ~ '^\d{4}-\d{2}-\d{2}$'),
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now()
);

-- fate needs one id per object, so a membership has its own.
CREATE TABLE project_members (
  id uuid not null unique default gen_random_uuid(),
  project_id uuid not null references projects (id) on delete cascade,
  user_id uuid not null references users (id) on delete cascade,
  role text not null check (role in ('owner', 'member')),
  -- Who sent the invite, for the limit on invites per day
  invited_by uuid references users (id) on delete set null,
  joined_at timestamptz not null default clock_timestamp(),
  primary key (project_id, user_id)
);

CREATE INDEX project_members_user_id ON project_members (user_id);
CREATE INDEX project_members_invited_by ON project_members (invited_by, joined_at);

CREATE TABLE tasks (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects (id) on delete cascade,
  title text not null check (length(title) between 1 and 200),
  notes text not null default '',
  status text not null default 'todo' check (status in ('todo', 'doing', 'done')),
  assignee_id uuid references users (id) on delete set null,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now()
);

CREATE INDEX tasks_project_id ON tasks (project_id, created_at, id);
CREATE INDEX tasks_assignee_id ON tasks (assignee_id);

CREATE TABLE comments (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks (id) on delete cascade,
  author_id uuid references users (id) on delete set null,
  body text not null check (length(body) between 1 and 5000),
  created_at timestamptz not null default clock_timestamp()
);

CREATE INDEX comments_task_id ON comments (task_id, created_at, id);

-- ROLLBACK --

DROP TABLE comments;
DROP TABLE tasks;
DROP TABLE project_members;
DROP TABLE projects;
