
CREATE TABLE users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  email_verified_at timestamp with time zone,
  password text not null,
  google_id text,
  last_login_at timestamp with time zone,
  last_login_ip inet,
  last_login_user_agent text,
  is_superuser boolean not null default false,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now()
);

-- ROLLBACK --

DROP TABLE users;