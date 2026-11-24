import { type Postgres } from '@devmoods/express-extras';
import { type } from 'arktype';
import { type Request } from 'express';

import {
  createSyncEngine,
  type EntityConfig,
  type InferEntities,
  type Write,
} from '../server.js';

interface Context {
  userId: string;
}

declare const postgres: Postgres;

const things = { table: 'things', fields: { name: type('string') } };

const withUser = {
  defaults: ({ userId }: Context) => ({ created_by: userId }),
};

// `authorize` has a parameter, so TypeScript looks at `entities` before it
// knows what it returns.
const options = {
  postgres,
  authorize: async ({ req }: { req: Request }): Promise<Context> => ({
    userId: req.ip!,
  }),
};

describe('Context is inferred from authorize', () => {
  test('with hooks inline', () => {
    const engine = createSyncEngine({
      postgres,
      async authorize({ req }) {
        return { userId: req.ip! };
      },
      entities: {
        things: {
          ...things,
          defaults(context) {
            expectTypeOf(context).toEqualTypeOf<Context>();
            return { created_by: context.userId };
          },
          beforeWrite({ context }) {
            expectTypeOf(context).toEqualTypeOf<Context>();
          },
        },
      },
    });
    expectTypeOf(engine.apply).parameter(2).toEqualTypeOf<Context>();
  });

  test('with hooks inline, with a type on the parameter', () => {
    const engine = createSyncEngine({
      postgres,
      async authorize({ req }): Promise<Context> {
        return { userId: req.ip! };
      },
      entities: {
        things: {
          ...things,
          defaults: ({ userId }: Context) => ({ created_by: userId }),
          beforeWrite: ({ context }: Write<Context>) => ({
            updated_by: context.userId,
          }),
        },
      },
    });
    expectTypeOf(engine.apply).parameter(2).toEqualTypeOf<Context>();
  });

  test('with a shared helper, next to inline hooks', () => {
    const engine = createSyncEngine({
      postgres,
      async authorize({ req }) {
        return { userId: req.ip! };
      },
      entities: {
        things: { ...things, ...withUser },
        others: { ...things, ...withUser },
        more: {
          ...things,
          defaults(context) {
            expectTypeOf(context).toEqualTypeOf<Context>();
            return { created_by: context.userId };
          },
        },
      },
    });
    expectTypeOf(engine.apply).parameter(2).toEqualTypeOf<Context>();
    expectTypeOf<InferEntities<typeof engine>>().toEqualTypeOf<
      Record<'things' | 'others' | 'more', { id: string } & { name: string }>
    >();
  });

  test('with an EntityConfig', () => {
    const config: EntityConfig<Context> = { ...things, ...withUser };
    const engine = createSyncEngine({
      postgres,
      async authorize({ req }): Promise<Context> {
        return { userId: req.ip! };
      },
      entities: { things: config },
    });
    expectTypeOf(engine.apply).parameter(2).toEqualTypeOf<Context>();
  });

  test('with authorize in a shared object, or without a parameter', () => {
    const shared = createSyncEngine({
      ...options,
      entities: { things: { ...things, ...withUser } },
    });
    expectTypeOf(shared.apply).parameter(2).toEqualTypeOf<Context>();

    const plain = createSyncEngine({
      postgres,
      authorize: () => ({ userId: 'alice' }),
      entities: { things: { ...things, ...withUser } },
    });
    expectTypeOf(plain.apply).parameter(2).toEqualTypeOf<Context>();
  });
});

describe('hooks that want another context are refused', () => {
  test('a different one', () => {
    createSyncEngine({
      postgres,
      async authorize({ req }): Promise<Context> {
        return { userId: req.ip! };
      },
      entities: {
        things: {
          ...things,
          // @ts-expect-error authorize does not return an id
          defaults: ({ id }: { id: number }) => ({ created_by: id }),
        },
      },
    });
  });

  test('one with more in it', () => {
    const asAdmin = {
      defaults: ({ admin }: Context & { admin: boolean }) => ({ admin }),
    };
    createSyncEngine({
      postgres,
      async authorize({ req }): Promise<Context> {
        return { userId: req.ip! };
      },
      // @ts-expect-error authorize does not return admin
      entities: { things: { ...things, ...asAdmin } },
    });

    const adminOnly = {
      beforeWrite(write: Write<Context & { admin: boolean }>) {
        return { admin: write.context.admin };
      },
    };
    createSyncEngine({
      postgres,
      async authorize({ req }): Promise<Context> {
        return { userId: req.ip! };
      },
      // @ts-expect-error authorize does not return admin
      entities: { things: { ...things, ...adminOnly } },
    });
  });
});
