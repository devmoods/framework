-- Migration update_subscriptions created Sat Feb 08 2025 12:49:24 GMT+0100 (Central European Standard Time)

ALTER TABLE users ADD COLUMN subscription_ends_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE users ADD COLUMN subscription_plan TEXT;

-- ROLLBACK --

ALTER TABLE users DROP COLUMN subscription_ends_at;
ALTER TABLE users DROP COLUMN subscription_plan;