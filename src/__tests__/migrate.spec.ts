import { Migrator } from '../migrate.js';
import { createPostgres } from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
beforeAll(async () => {
  postgres = createPostgres();
});

afterAll(async () => {
  await postgres.end();
});

test('migrate.init', async () => {
  await postgres.query('DROP TABLE IF EXISTS migrations');

  const migrate = new Migrator();
  await migrate.init();

  // Make sure the migrations table exists
  await postgres.query('SELECT * FROM migrations');
});

test('migrate.up', async () => {
  await postgres.query('DROP TABLE IF EXISTS migrations');

  const migrator = new Migrator();
  await migrator.init();

  // Make sure the migrations table exists
  const version = await migrator.runMigrations('up');
  expect(version).toEqual(0);
});
