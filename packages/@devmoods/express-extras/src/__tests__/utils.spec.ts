import { importOptional, readEnv } from '../utils.js';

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
});

describe('importOptional', () => {
  test('returns the loaded module', async () => {
    await expect(
      importOptional('some-package', async () => 'module', 'The thing'),
    ).resolves.toEqual('module');
  });

  test('says what to install when the package is missing', async () => {
    const cause = Object.assign(
      new Error("Cannot find package 'some-package' imported from /app"),
      { code: 'ERR_MODULE_NOT_FOUND' },
    );

    await expect(
      importOptional('some-package', () => Promise.reject(cause), 'The thing'),
    ).rejects.toThrow(
      'The thing needs the package "some-package", but it is not installed. Add it to your app: pnpm add -D some-package',
    );
  });

  test.each([
    Object.assign(new Error("Cannot find package 'other' imported from x"), {
      code: 'ERR_MODULE_NOT_FOUND',
    }),
    new Error('some-package failed to start'),
    undefined,
  ])('rethrows other errors', async (error) => {
    await expect(
      importOptional('some-package', () => Promise.reject(error), 'The thing'),
    ).rejects.toBe(error);
  });
});
