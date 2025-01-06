-- Migration add_posts_user created Sun Jan 05 2025 22:40:49 GMT+0100 (Central European Standard Time)

ALTER TABLE posts ADD COLUMN user_id bigint references users(id);

-- ROLLBACK --

ALTER TABLE posts DROP COLUMN user_id;
