-- Migration users created Thu Jan 02 2025 19:04:02 GMT+0100 (Central European Standard Time)

CREATE TABLE users (
  id bigserial primary key,
  gid uuid not null,
  name text not null,
  email text unique not null,
  email_verified_at timestamp with time zone,
  password varchar(255),
  last_login_at timestamp with time zone,
  last_login_ip inet,
  last_login_user_agent text,
  is_superuser boolean not null default false,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now()
);

-- ROLLBACK --

DROP TABLE users;
