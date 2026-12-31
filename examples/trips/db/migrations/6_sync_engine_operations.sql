CREATE INDEX sync_engine_operations_created_at ON sync_engine_operations (created_at);

-- ROLLBACK --

DROP INDEX sync_engine_operations_created_at;
