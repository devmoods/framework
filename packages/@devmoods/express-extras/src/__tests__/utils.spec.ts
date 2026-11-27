import { readEnv } from '../utils.js';

test('readEnv', () => {
  expect(readEnv('FOO')).toEqual(undefined);
  expect(readEnv('FOO', 'foo')).toEqual('foo');

  process.env.FOO = 'foo';
  expect(readEnv('FOO')).toEqual('foo');

  process.env.FOO = 'foo';
  expect(readEnv('FOO', 'bar')).toEqual('foo');

  process.env.USE_FOO = 'true';
  expect(readEnv.boolean('USE_FOO', false)).toEqual(true);

  process.env.USE_FOO = 'false';
  expect(readEnv.boolean('USE_FOO', true)).toEqual(false);

  process.env.FOO_LIMIT = '1';
  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(1);

  delete process.env.FOO_LIMIT;
  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(2);

  process.env.FOO_LIMIT = '   ';
  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(2);

  process.env.FOO_LIMIT = 'not-a-number';
  expect(() => readEnv.number('FOO_LIMIT', 2)).toThrow(
    'Expected finite number for env FOO_LIMIT',
  );

  process.env.FOO_LIMIT = 'Infinity';
  expect(() => readEnv.number('FOO_LIMIT', 2)).toThrow(
    'Expected finite number for env FOO_LIMIT',
  );
  delete process.env.FOO_LIMIT;
});
