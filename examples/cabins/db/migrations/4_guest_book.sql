CREATE INDEX reviews_cabin_id_created_at_id ON reviews (cabin_id, created_at DESC, id);

-- ROLLBACK --

DROP INDEX reviews_cabin_id_created_at_id;
