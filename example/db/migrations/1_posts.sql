-- Migration posts created Sat Oct 12 2024 17:19:55 GMT+0200 (Central European Summer Time)

CREATE TABLE posts (
  id bigserial primary key,
  title text,
  content text,
  created_at timestamptz default (now() at time zone 'utc'),
  updated_at timestamptz default (now() at time zone 'utc')
)

-- ROLLBACK --

DROP TABLE posts;