
CREATE TABLE reviews (
  id bigserial primary key,
  user_id uuid references users(id),
  title text,
  content text,
  created_at timestamptz default (now() at time zone 'utc'),
  updated_at timestamptz default (now() at time zone 'utc')
)

-- ROLLBACK --

DROP TABLE reviews;