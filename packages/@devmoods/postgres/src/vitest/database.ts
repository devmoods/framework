import { setTimeout as sleep } from 'node:timers/promises';

import { type Postgres, PostgresError } from '../postgres.js';
import { sql } from '../sql.js';

/**
 * The same server and options as `baseUrl`, but another database.
 */
export function withDatabase(baseUrl: string, dbName: string) {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

/**
 * Make a database that is only used as a template. Postgres can not copy a
 * database that someone is connected to, so nobody is allowed to connect.
 */
export async function closeTemplate(postgres: Postgres, dbName: string) {
  // Without this, the background workers of TimescaleDB connect again.
  await postgres.query(
    sql`ALTER DATABASE ${sql.identifier(dbName)} ALLOW_CONNECTIONS false`,
  );
  try {
    await postgres.query(
      sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${dbName}`,
    );
    /* v8 ignore next 4 -- @preserve */
  } catch {
    // Only a superuser can end the sessions of another user. If they stay
    // connected, `copyDatabase()` fails and tells who they are.
  }
}

/**
 * Copy a database, and wait a while if someone is connected to it.
 *
 * Postgres itself waits 5 seconds, which is also how long a Vitest test can
 * take. So look for sessions first, to fail before the test times out.
 */
export async function copyDatabase(
  postgres: Pick<Postgres, 'all' | 'query'>,
  templateDbName: string,
  dbName: string,
  timeout = 3000,
) {
  const deadline = Date.now() + timeout;

  for (;;) {
    // Postgres ends autovacuum workers by itself.
    const sessions = await postgres.all<{ pid: number; name: string }>(
      sql`
        SELECT pid, coalesce(nullif(application_name, ''), backend_type, 'unknown') AS name
        FROM pg_stat_activity
        WHERE datname = ${templateDbName}
          AND backend_type IS DISTINCT FROM 'autovacuum worker'
      `,
    );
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
      }
    }

    if (Date.now() >= deadline) {
      const names = sessions.map(({ name, pid }) => `${name} (pid ${pid})`);
      throw new Error(
        `Can not copy the database "${templateDbName}" because something is connected to it: ${names.join(', ') || 'unknown'}`,
        { cause },
      );
    }

    await sleep(50);
  }
}
