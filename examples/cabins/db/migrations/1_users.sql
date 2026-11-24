CREATE TABLE users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  email_verified_at timestamptz,
  password text not null,
  google_id text unique,
  last_login_at timestamptz,
  last_login_ip inet,
  last_login_user_agent text,
  is_superuser boolean not null default false,
  stripe_customer_id text unique,
  stripe_subscription jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ROLLBACK --

DROP TABLE users;
