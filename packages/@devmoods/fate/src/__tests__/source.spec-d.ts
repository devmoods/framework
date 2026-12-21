import { type Postgres, sql } from '@devmoods/postgres';
import { dataView } from '@nkzw/fate/server';

import { createPostgresSources, type PostgresTable } from '../source.js';

interface Context {
  user: { id: string } | null;
}

// fate wants `Record<string, unknown>`, and an interface is not one
// oxlint-disable-next-line typescript/consistent-type-definitions
type UserRow = { id: string; name: string };

declare const postgres: Postgres;

const view = dataView<UserRow>('User')({ id: true, name: true });

describe('scope', () => {
  test('is a function of the context, or null', () => {
    createPostgresSources<Context>({
      postgres,
      tables: {
        users: {
          view,
          scope: (ctx) => {
            expectTypeOf(ctx).toEqualTypeOf<Context>();

            return sql`t.id = ${ctx.user?.id ?? null}`;
          },
        },
      },
    });
    createPostgresSources<Context>({
      postgres,
      tables: { users: { view, scope: null } },
    });
  });

  test('must be given', () => {
    createPostgresSources<Context>({
      postgres,
      // @ts-expect-error scope is missing
      tables: { users: { view } },
    });
    // @ts-expect-error scope is missing
    const table: PostgresTable<Context> = { view };
    void table;
    createPostgresSources<Context>({
      postgres,
      // @ts-expect-error scope may not be undefined
      tables: { users: { view, scope: undefined } },
    });
  });

  test('gives SQL, for the context of the sources', () => {
    createPostgresSources<Context>({
      postgres,
      tables: {
        users: {
          view,
          // @ts-expect-error a string is not SQL
          scope: (ctx) => `t.id = ${ctx.user?.id}`,
        },
      },
    });
    createPostgresSources<Context>({
      postgres,
      tables: {
        users: {
          view,
          // @ts-expect-error the context has no teamId
          scope: (ctx: { teamId: string }) => sql`t.team_id = ${ctx.teamId}`,
        },
      },
    });
  });
});
