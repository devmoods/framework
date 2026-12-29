import * as crypto from 'node:crypto';

import { type QueryResultRow } from 'pg';
import { inject } from 'vitest';

import { createTestPostgres } from './utils.js';

import { createPostgres, PostgresError } from '../postgres.js';
import { sql, type SqlStatement } from '../sql.js';
import {
  closeDatabase,
  copyDatabase,
  dropDatabase,
  withDatabase,
} from '../vitest/database.js';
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
  isolate.transaction(async () => {
    const transactionDatabase = await currentDatabase();

    await isolate.db(async () => {
      expect(await currentDatabase()).not.toEqual(transactionDatabase);
    })();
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

    await closeDatabase(admin, template);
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

describe('dropDatabase', () => {
  const admin = createPostgres();
  // A user that can create databases, but is not a superuser.
  const user = `test_user_${crypto.randomBytes(8).toString('hex')}`;
  const owner = createPostgres({ url: userUrl('postgres') });

  function userUrl(dbName: string) {
    const url = new URL(withDatabase(inject('connectionString'), dbName));
    url.username = user;
    url.password = user;
    return url.toString();
  }

  beforeAll(async () => {
    await admin.query(`CREATE ROLE ${user} LOGIN CREATEDB PASSWORD '${user}'`);
  });

  afterAll(async () => {
    await owner.end();
    await admin.query(`DROP DATABASE IF EXISTS ${user} WITH (FORCE)`);
    await admin.query(`DROP ROLE ${user}`);
    await admin.end();
  });

  test('drops when FORCE meets a session that the user can not end', async ({
    onTestFinished,
  }) => {
    await owner.query(`CREATE DATABASE ${user}`);

    const leftOpen = createPostgres({ url: userUrl(user) });
    onTestFinished(() => leftOpen.end());
    leftOpen.getCurrentPool().on('error', () => {});
    await leftOpen.query('SELECT 1');

    // Instead of an autovacuum worker, which can take a minute to start. The
    // user can not end this session either.
    const worker = createPostgres({
      url: withDatabase(inject('connectionString'), user),
    });
    onTestFinished(() => worker.end());
    await worker.query('SELECT 1');

    const errors: unknown[] = [];
    const reconnects: unknown[] = [];
    const query = async <T extends QueryResultRow>(
      statement: string | SqlStatement,
    ) => {
      const result = await owner.query<T>(statement).catch((error: unknown) => {
        errors.push(error);
        throw error;
      });

      // Like a client that connects again when its session is ended.
      const client = createPostgres({ url: userUrl(user) });
      reconnects.push(
        await client.query('SELECT 1').catch((error: unknown) => error),
      );
      await client.end();

      // Postgres ends an autovacuum worker in the drop without FORCE, which is
      // the next query when the sessions are ended.
      if (reconnects.length === 2) {
        await worker.end();
      }

      return result;
    };

    await dropDatabase({ query }, user);

    expect(errors).toEqual([expect.objectContaining({ code: '42501' })]);
    expect(reconnects).toEqual([
      // After the database is closed, and after the sessions are ended.
      expect.objectContaining({ code: '55000' }),
      expect.objectContaining({ code: '55000' }),
      // After the drop.
      expect.objectContaining({ code: '3D000' }),
    ]);
  });

  test('does not try again after other errors', async () => {
    const error = new PostgresError('the server is out of memory', {
      code: '53200',
    });
    const query = vi.fn().mockRejectedValue(error);

    await expect(dropDatabase({ query }, 'name')).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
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

describe('isolate.db and onTestFinished', () => {
  test(
    'runs the hooks of the test before it drops the database',
    isolate.db(async ({ onTestFinished }) => {
      // Like a LISTEN, a connection of its own that a hook closes.
      const client = await postgres.connectClient();
      onTestFinished(async () => {
        await client.query('SELECT 1');
        await client.end();
      });
    }),
  );

  test('drops the database after the test', async ({ onTestFinished }) => {
    let name = '';
    // Added first, so it runs last.
    onTestFinished(async () => {
      const databases = await postgres.all(
        sql`SELECT 1 FROM pg_database WHERE datname = ${name}`,
      );

      expect(databases).toEqual([]);
    });

    await isolate.db(async () => {
      name = await currentDatabase();
    })();

    expect(name).not.toEqual('');
  });
});

describe('test.each and test.for get their values', () => {
  test.each([
    [1, 'one'],
    [2, 'two'],
  ])(
    'isolate.transaction with test.each %i',
    isolate.transaction(async (number, word) => {
      const row = await postgres.get<{ number: number; word: string }>(
        sql`SELECT ${number}::int AS number, ${word}::text AS word`,
      );

      expect(row).toEqual({ number, word });
    }),
  );

  test.each([[null, 'one']])(
    'isolate.db with test.each %s %s',
    isolate.db(async (nothing, word) => {
      expect(nothing).toBeNull();
      expect(word).toEqual('one');
      expect(await currentDatabase()).not.toEqual(
        decodeURIComponent(
          new URL(inject('connectionString')).pathname.slice(1),
        ),
      );
    }),
  );

  test.for(['one'])(
    'isolate.db with test.for %s',
    isolate.db(async (word, { task }) => {
      expect(word).toEqual('one');
      expect(task.name).toEqual('isolate.db with test.for one');
    }),
  );
});
