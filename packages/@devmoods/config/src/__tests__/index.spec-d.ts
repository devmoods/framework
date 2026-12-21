import { define, t, type ConfigFromDefs, type Def } from '../index.js';

test('parsers without a default', () => {
  expectTypeOf(t.string()).toEqualTypeOf<Def<string>>();
  expectTypeOf(t.boolean()).toEqualTypeOf<Def<boolean>>();
  expectTypeOf(t.number()).toEqualTypeOf<Def<number | undefined>>();
  expectTypeOf(t.enum(['a', 'b'])).toEqualTypeOf<Def<'a' | 'b' | undefined>>();
});

test('parsers with a default', () => {
  expectTypeOf(t.number(1)).toEqualTypeOf<Def<number>>();
  expectTypeOf(t.enum(['a', 'b'], 'a')).toEqualTypeOf<Def<'a' | 'b'>>();

  const values = ['a', 'b'] as const;

  expectTypeOf(t.enum(values, 'b')).toEqualTypeOf<Def<'a' | 'b'>>();

  // @ts-expect-error the default must be one of the values
  t.enum(['a', 'b'], 'c');
  // @ts-expect-error the default must be a number
  t.number('1');
});

test('t.required', () => {
  expectTypeOf(t.required(t.number())).toEqualTypeOf<Def<number>>();
  expectTypeOf(t.required(t.enum(['a', 'b']))).toEqualTypeOf<Def<'a' | 'b'>>();
  expectTypeOf(t.required(t.string())).toEqualTypeOf<Def<string>>();

  // Only required sometimes, so it keeps undefined
  const when = (env: Readonly<Record<string, string | undefined>>) =>
    env.NODE_ENV === 'production';

  expectTypeOf(t.required(t.number(), { when })).toEqualTypeOf<
    Def<number | undefined>
  >();
  expectTypeOf(t.required(t.number(1), { when })).toEqualTypeOf<Def<number>>();

  // @ts-expect-error when must give a boolean
  t.required(t.string(), { when: () => 'yes' });
});

test('ConfigFromDefs', () => {
  const defs = define({
    PORT: t.number(3000),
    TIMEOUT: t.number(),
    MODE: t.enum(['a', 'b']),
    SECRET: t.required(t.string()),
    LIMIT: t.required(t.number()),
  });

  expectTypeOf<ConfigFromDefs<typeof defs>>().toEqualTypeOf<{
    PORT: number;
    TIMEOUT: number | undefined;
    MODE: 'a' | 'b' | undefined;
    SECRET: string;
    LIMIT: number;
  }>();
});
