-- A trip is a space in the sync engine, so every synced table has `trip_id`.
-- The trip itself is synced too: it is the one row in `trips` in its space.
CREATE TABLE trips (
  id uuid primary key,
  trip_id uuid not null check (trip_id = id),
  name text not null,
  destination text not null default '',
  starts_on text,
  ends_on text,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- There is no foreign key to `trips`: the owner is added right before the
-- trip is, by the first write to the space. A user who is on a trip can not be
-- deleted, so a trip is never without an owner.
CREATE TABLE trip_members (
  trip_id uuid not null,
  user_id uuid not null references users (id),
  role text not null check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (trip_id, user_id)
);

CREATE UNIQUE INDEX trip_members_owner ON trip_members (trip_id) WHERE role = 'owner';
CREATE INDEX trip_members_user_id ON trip_members (user_id);

CREATE TABLE trip_invites (
  token_hash text primary key,
  trip_id uuid not null references trips (id) on delete cascade,
  created_by uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null
);

CREATE TABLE items (
  id uuid primary key,
  trip_id uuid not null,
  name text not null,
  category text not null,
  quantity integer not null default 1,
  assignee_id uuid references users (id) on delete set null,
  packed boolean not null default false,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

CREATE INDEX items_trip_id ON items (trip_id);

CREATE TABLE plans (
  id uuid primary key,
  trip_id uuid not null,
  day text not null,
  time text,
  title text not null,
  note text not null default '',
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

CREATE INDEX plans_trip_id ON plans (trip_id);

CREATE TABLE expenses (
  id uuid primary key,
  trip_id uuid not null,
  title text not null,
  -- In øre
  amount integer not null check (amount > 0),
  paid_by_id uuid not null references users (id),
  shared_by uuid[] not null check (cardinality(shared_by) > 0),
  spent_on text not null,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

CREATE INDEX expenses_trip_id ON expenses (trip_id);

-- ROLLBACK --

DROP TABLE expenses;
DROP TABLE plans;
DROP TABLE items;
DROP TABLE trip_invites;
DROP TABLE trip_members;
DROP TABLE trips;
