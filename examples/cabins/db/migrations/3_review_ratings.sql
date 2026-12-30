CREATE INDEX reviews_cabin_id_rating ON reviews (cabin_id, rating);
DROP INDEX reviews_cabin_id;

-- ROLLBACK --

CREATE INDEX reviews_cabin_id ON reviews (cabin_id);
DROP INDEX reviews_cabin_id_rating;
