import { inject } from 'vitest';

import { createTestPostgres } from './utils.js';

import { createPostgres, PostgresError } from '../postgres.js';
import { sql } from '../sql.js';
import { closeTemplate, copyDatabase } from '../vitest/database.js';
import { testIsolation } from '../vitest/index.js';

const postgres = createPostgres();
const isolate = testIsolation(postgres);

const currentDatabase = async (database = postgres) => {
  const { name } = await database.get<{ name: string }>(
    sql`SELECT current_database() AS name`,
  );
  return name;
};

test(
  'postgres vitest isolate.db',
  isolate.db(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);

test(
  'postgres vitest isolate.transaction 1',
  isolate.transaction(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);

test(
  'postgres vitest isolate.transaction 2',
  isolate.transaction(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);

test(
  'isolate.transaction runs queries started at the same time',
  isolate.transaction(async () => {
    // The whole test is one transaction, and the queries share its connection
    const results = await Promise.all([
      postgres.get('SELECT 1 AS n FROM pg_sleep(0.02)'),
      postgres.get('SELECT 2 AS n'),
    ]);
    expect(results).toEqual([{ n: 1 }, { n: 2 }]);
  }),
);

test(
  'isolate.db works while isolate.transaction is connected',
  isolate.transaction(async (context) => {
    const transactionDatabase = await currentDatabase();

    await isolate.db(async () => {
      expect(await currentDatabase()).not.toEqual(transactionDatabase);
    })(context);
  }),
);

test('nobody can connect to the template', async () => {
  const template = createPostgres({ url: inject('templateConnectionString') });

  await expect(template.query('SELECT 1')).rejects.toThrow(
    'not currently accepting connections',
  );

  await template.end();
});

describe('copyDatabase', () => {
  const admin = createPostgres();

  afterAll(async () => {
    await admin.end();
  });

  test('copies a template that was in use before it was closed', async () => {
    await using handle = await createTestPostgres();
    const template = await currentDatabase(handle.postgres);
    const copy = `${template}_copy`;

    await closeTemplate(admin, template);
    await copyDatabase(admin, template, copy);

    await admin.query(sql`DROP DATABASE ${sql.identifier(copy)}`);
  });

  test('waits until nobody is connected to the template', async () => {
    await using handle = await createTestPostgres();
    const template = await currentDatabase(handle.postgres);
    const copy = `${template}_copy`;
    // So the background workers of TimescaleDB stay away.
    await admin.query(
      sql`ALTER DATABASE ${sql.identifier(template)} ALLOW_CONNECTIONS false`,
    );

    const all = vi.spyOn(admin, 'all');
    const result = copyDatabase(admin, template, copy);
    // The second check means that the first one found the connection.
    await vi.waitFor(() => expect(all).toHaveBeenCalledTimes(2));
    await handle.postgres.end();
    await result;

    await admin.query(sql`DROP DATABASE ${sql.identifier(copy)}`);
  });

  test('tells who is connected to the template', async () => {
    await using handle = await createTestPostgres({
      application_name: 'the blocker',
    });
    const template = await currentDatabase(handle.postgres);

    await expect(
      copyDatabase(admin, template, `${template}_copy`, 100),
    ).rejects.toThrow(/because something is connected to it: .*the blocker/);
  });

  // Someone can connect after the check. Postgres uses 5 seconds to fail then,
  // so the error is faked.
  const inUse = new PostgresError('source database is being accessed', {
    code: '55006',
  });

  test('tries again when the template is in use', async () => {
    const all = vi.fn().mockResolvedValue([]);
    const query = vi.fn().mockRejectedValueOnce(inUse);

    await copyDatabase({ all, query }, 'template', 'copy');

    expect(query).toHaveBeenCalledTimes(2);
  });

  test('tells who connected after the check', async () => {
    const all = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ pid: 1, name: 'the blocker' }]);
    const query = vi.fn().mockRejectedValue(inUse);

    await expect(
      copyDatabase({ all, query }, 'template', 'copy', 0),
    ).rejects.toThrow(
      expect.objectContaining({
        message:
          'Can not copy the database "template" because something is connected to it: the blocker (pid 1)',
        cause: inUse,
      }),
    );
  });

  test('says unknown when the blocker is already gone', async () => {
    const all = vi.fn().mockResolvedValue([]);
    const query = vi.fn().mockRejectedValue(inUse);

    await expect(
      copyDatabase({ all, query }, 'template', 'copy', 0),
    ).rejects.toThrow('something is connected to it: unknown');
  });

  test('does not try again after other errors', async () => {
    await expect(
      copyDatabase(admin, 'does_not_exist', 'copy'),
    ).rejects.toMatchObject({ code: '3D000' });
  });
});

test(
  'isolate.db drops the database even when another connection is still open',
  isolate.db(async () => {
    const extra = createPostgres({
      url: postgres.getCurrentPool().options.connectionString,
    });
    // Hold an open connection on the isolated database without closing it
    // before the test returns; destroy() must still drop it cleanly.
    await extra.query('SELECT 1');
    // End the extra pool on next tick after teardown force-drops the DB,
    // ignoring the expected termination error.
    extra.getCurrentPool().on('error', () => {});
    setTimeout(() => {
      void extra.end();
    }, 50);
  }),
);
