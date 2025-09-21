import { promises as fs } from 'node:fs';

import { generateDatabaseTypes } from '../postgres-ts-generator.js';
import { createPostgres } from '../postgres.js';
import { sql } from '../sql.js';

test('generateDatabaseTypes', async () => {
  const postgres = createPostgres({
    url: 'postgresql://localhost:5432/express_extras_generator',
  });

  await postgres.query('DROP TABLE IF EXISTS app_users');
  await postgres.query(
    sql`CREATE TABLE app_users (
      id bigserial primary key,
      uid uuid not null,
      name varchar(255),
      bio text,
      age numeric,
      score float not null,
      birth_date date,
      birth_time time with time zone,
      metadata_jsonb jsonb,
      metadata_json json,
      last_login_at timestamp with time zone,
      last_login_ip inet,
      last_login_user_agent text,
      extras bytea,
      favorite_number integer,
      is_superuser boolean not null default false,
      created_at timestamp with time zone not null default now(),
      updated_at timestamp with time zone not null default now()
    )`,
  );

  const outputPath = '/tmp/devmoods-generated-types.ts';

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  expect(await fs.readFile(outputPath, 'utf-8')).toMatchSnapshot();
  await fs.unlink(outputPath);

  await postgres.end();
});
