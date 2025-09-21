-- NO TRANSACTION --

CREATE TABLE test_d (
  id serial primary key,
  name varchar(255)
);

INSERT INTO test_d (name) VALUES ('Hello World');

-- ROLLBACK --

DROP TABLE test_d;