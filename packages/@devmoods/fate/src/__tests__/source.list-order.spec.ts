import type * as fate from '@nkzw/fate/server';

import { createTestPostgres, tables, type Context } from './utils.js';

import { createPostgresSources } from '../source.js';

// Like a fate version that keeps the order of `list()` elsewhere
vi.mock('@nkzw/fate/server', async (importOriginal) => {
  const original = await importOriginal<typeof fate>();
  return {
    ...original,
    list: (...args: Parameters<typeof original.list>) =>
      Object.fromEntries(Object.entries(original.list(...args))),
  };
});

const postgres = createTestPostgres();

afterAll(() => postgres.end());

test('says when it can not read the order of list()', () => {
  expect(() =>
    createPostgresSources<Context>({ postgres, tables: tables() }),
  ).toThrow(
    'tables.projects.relations.tasks: this version of fate keeps the order of list() where @devmoods/fate can not read it. Give the relation an orderBy, or update @devmoods/fate.',
  );
});
