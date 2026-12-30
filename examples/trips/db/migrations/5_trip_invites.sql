CREATE INDEX trip_invites_trip_id ON trip_invites (trip_id);

-- ROLLBACK --

DROP INDEX trip_invites_trip_id;
