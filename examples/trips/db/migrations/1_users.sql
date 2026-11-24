CREATE TABLE users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ROLLBACK --

DROP TABLE users;
