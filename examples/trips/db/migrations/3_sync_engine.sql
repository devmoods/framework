-- `syncTables` from @devmoods/sync-engine/server

CREATE TABLE sync_engine_spaces (
  space_id text primary key,
  revision bigint not null default 0,
  -- Bump to make every client drop its copy and pull again.
  epoch integer not null default 0
);

CREATE TABLE sync_engine_changes (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  entity text not null,
  entity_id text not null,
  revision bigint not null,
  deleted boolean not null,
  primary key (space_id, entity, entity_id)
);

CREATE UNIQUE INDEX sync_engine_changes_revision ON sync_engine_changes (space_id, revision);

CREATE TABLE sync_engine_operations (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  operation_id text not null,
  created_at timestamptz not null default now(),
  primary key (space_id, operation_id)
);

-- ROLLBACK --

DROP TABLE sync_engine_operations;
DROP TABLE sync_engine_changes;
DROP TABLE sync_engine_spaces;
