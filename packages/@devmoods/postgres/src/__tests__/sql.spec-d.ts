import { type SqlStatement, sql } from '../sql.js';

// Like the types from `generate-types`: interfaces, not type aliases.
interface User {
  id: string;
  name: string | null;
  score: number;
  created_at: Date;
}

interface NewUser {
  id?: string | number;
  name?: string | null;
  score: number;
  created_at?: Date | string;
}

describe('spreadUpdate', () => {
  test('takes some columns of the table', () => {
    expectTypeOf(
      sql.spreadUpdate<User>({ name: 'a' }),
    ).toEqualTypeOf<SqlStatement>();

    sql.spreadUpdate<User>({ name: null, score: 1 });
    sql.spreadUpdate<User>({ score: undefined });
    sql.spreadUpdate<User>({});
  });

  test('refuses columns that are not in the table', () => {
    // @ts-expect-error no such column
    sql.spreadUpdate<User>({ nmae: 'a' });
    // @ts-expect-error score is a number
    sql.spreadUpdate<User>({ score: '1' });
    // @ts-expect-error score is not null
    sql.spreadUpdate<User>({ score: null });
  });

  test('takes any columns without a type', () => {
    sql.spreadUpdate({ anything: 1, other: 'a' });
    // @ts-expect-error not an object of columns
    sql.spreadUpdate('name');
  });
});

describe('spreadInsert', () => {
  test('takes a row or rows with the required columns', () => {
    expectTypeOf(
      sql.spreadInsert<NewUser>({ score: 1 }),
    ).toEqualTypeOf<SqlStatement>();

    sql.spreadInsert<NewUser>({ id: 1, score: 1, created_at: '2026-01-01' });
    sql.spreadInsert<NewUser>([{ score: 1 }, { score: 2, name: 'b' }]);
  });

  test('refuses rows that do not match the table', () => {
    // @ts-expect-error score is required
    sql.spreadInsert<NewUser>({ name: 'a' });
    // @ts-expect-error no such column
    sql.spreadInsert<NewUser>({ score: 1, nmae: 'a' });
    // @ts-expect-error score is a number
    sql.spreadInsert<NewUser>([{ score: 1 }, { score: '2' }]);
    // @ts-expect-error created_at is a Date or a string
    sql.spreadInsert<NewUser>({ score: 1, created_at: 1 });
  });

  test('infers the row type without one', () => {
    sql.spreadInsert({ name: 'a', score: 1 });
    sql.spreadInsert([{ name: 'a' }, { name: 'b' }]);
    // @ts-expect-error not an object of columns
    sql.spreadInsert('name');
  });
});

describe('sql', () => {
  test('raw, identifier and literal take strings', () => {
    expectTypeOf(
      sql`SELECT ${sql.raw('1')}, ${sql.identifier('id')}, ${sql.literal(null)}`,
    ).toEqualTypeOf<SqlStatement>();

    // @ts-expect-error raw text is a string
    sql.raw(1); // oxlint-disable-line devmoods/sql-raw-literal -- a type test
    // @ts-expect-error an identifier is a string
    sql.identifier(undefined);
  });
});
