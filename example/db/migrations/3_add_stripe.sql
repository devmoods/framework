-- Migration add_stripe created Mon Feb 03 2025 20:25:49 GMT+0100 (Central European Standard Time)

ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE users ADD COLUMN stripe_subscription jsonb;

-- ROLLBACK --

ALTER TABLE users DROP COLUMN stripe_customer_id;
ALTER TABLE users DROP COLUMN stripe_subscription;