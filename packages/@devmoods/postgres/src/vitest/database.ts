import { setTimeout as sleep } from 'node:timers/promises';

import { type Postgres, PostgresError } from '../postgres.js';
import { sql } from '../sql.js';

/**
 * The same server and options as `baseUrl`, but another database.
 */
export function withDatabase(baseUrl: string, dbName: string) {
  const url = new URL(baseUrl);
  url.pathname = `/${encodeURIComponent(dbName)}`;
  return url.toString();
}

/**
 * End the sessions in a database, and let nobody connect to it again. Postgres
 * can not copy or drop a database that someone is connected to.
 */
export async function closeDatabase(
  postgres: Pick<Postgres, 'query'>,
  dbName: string,
) {
  // Without this, the background workers of TimescaleDB connect again.
  await postgres.query(
    sql`ALTER DATABASE ${sql.identifier(dbName)} ALLOW_CONNECTIONS false`,
  );
  try {
    await postgres.query(
      // One session we may not end makes the whole query fail, so only take
      // those we may. Autovacuum workers have no user, so they are left out:
      // Postgres ends them by itself before it copies or drops.
      sql`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = ${dbName}
          AND usesysid IS NOT NULL
          AND (pg_has_role(usesysid, 'USAGE') OR pg_has_role('pg_signal_backend', 'USAGE'))
      `,
    );
    /* v8 ignore next 4 -- @preserve */
  } catch {
    // Only a superuser can end the sessions of a superuser. If they stay
    // connected, the copy or the drop fails.
  }
}

/**
 * Drop a database, also when someone is still connected to it.
 *
 * `WITH (FORCE)` fails with 42501 when there is a session we may not end. For a
 * user that is not a superuser, an autovacuum worker is such a session. A drop
 * without it ends autovacuum workers, but not the other sessions, so end those
 * we may first.
 */
export async function dropDatabase(
  postgres: Pick<Postgres, 'query'>,
  dbName: string,
) {
  try {
    await postgres.query(
      sql`DROP DATABASE IF EXISTS ${sql.identifier(dbName)} WITH (FORCE)`,
    );
  } catch (error) {
    if (!(error instanceof PostgresError && error.code === '42501')) {
      throw error;
    }

    await closeDatabase(postgres, dbName);
    // Postgres waits up to 5 seconds for the sessions to end.
    await postgres.query(
      sql`DROP DATABASE IF EXISTS ${sql.identifier(dbName)}`,
    );
  }
}

/**
 * Find out who is connected to a database. Postgres ends autovacuum workers by
 * itself before it copies. They are the sessions without a user. Only a
 * superuser can see the `backend_type` of every session.
 */
async function getSessions(postgres: Pick<Postgres, 'all'>, dbName: string) {
  return await postgres.all<{ pid: number; name: string }>(
    sql`
      SELECT pid, coalesce(nullif(application_name, ''), backend_type, 'unknown') AS name
      FROM pg_stat_activity
      WHERE datname = ${dbName} AND usesysid IS NOT NULL
    `,
  );
}

/**
 * Copy a database, and wait a while if someone is connected to it.
 *
 * Postgres itself waits 5 seconds, which is also how long a Vitest test can
 * take. So look for sessions first, to fail before the test times out. If
 * someone connects after that, Postgres waits anyway, so there is only time to
 * try again when `timeout` is longer than 5 seconds.
 */
export async function copyDatabase(
  postgres: Pick<Postgres, 'all' | 'query'>,
  templateDbName: string,
  dbName: string,
  timeout = 3000,
) {
  const deadline = performance.now() + timeout;

  for (;;) {
    let sessions = await getSessions(postgres, templateDbName);
    let cause: unknown;

    if (sessions.length === 0) {
      try {
        await postgres.query(
          sql`CREATE DATABASE ${sql.identifier(dbName)} TEMPLATE ${sql.identifier(templateDbName)}`,
        );
        return;
      } catch (error) {
        // 55006 is the error when someone is connected to the template.
        if (!(error instanceof PostgresError && error.code === '55006')) {
          throw error;
        }
        cause = error;
        sessions = await getSessions(postgres, templateDbName);
      }
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const names = sessions.map(({ name, pid }) => `${name} (pid ${pid})`);
      throw new Error(
        `Can not copy the database "${templateDbName}" because something is connected to it: ${names.join(', ') || 'unknown'}`,
        { cause },
      );
    }

    await sleep(Math.min(50, remaining));
  }
}
