-- From docs/auth.md, "Passkeys"
CREATE TABLE passkeys (
  -- From the device. Unique for all users, so nobody can add the passkey of
  -- somebody else.
  id text primary key,
  user_id uuid not null references users (id) on delete cascade,
  public_key text not null,
  counter bigint not null,
  transports text[] not null,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

CREATE INDEX passkeys_user_id ON passkeys (user_id);

-- ROLLBACK --

DROP TABLE passkeys;
