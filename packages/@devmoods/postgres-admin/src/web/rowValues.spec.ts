import { expect, test } from 'vitest';

import { prepareRowValues } from './rowValues.js';

const metadata = (
  overrides: Partial<{
    hasDefault: boolean;
    isGenerated: boolean;
    isIdentity: boolean;
  }> = {},
) => ({
  type: 'string',
  displayType: 'string',
  dbType: 'text',
  hasDefault: false,
  isGenerated: false,
  isIdentity: false,
  nullable: false,
  foreignKeys: [],
  ...overrides,
});

const table = {
  columnMetadata: {
    name: metadata(),
    created_at: metadata({ hasDefault: true }),
    generated_value: metadata({ isGenerated: true }),
    identity_value: metadata({ isIdentity: true }),
    tags: metadata({ hasDefault: true }),
  },
};

test('prepareRowValues leaves database defaults and generated values to Postgres', () => {
  expect(
    prepareRowValues(
      table,
      {
        name: '',
        created_at: '',
        generated_value: 'wrong',
        identity_value: 'wrong',
        tags: [],
      },
      true,
    ),
  ).toEqual({ name: '' });
});

test('prepareRowValues allows clearing a defaulted value during updates', () => {
  expect(prepareRowValues(table, { created_at: '' }, false)).toEqual({
    created_at: '',
  });
});
