import { importOptional } from '../importOptional.js';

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

  test('says to add a package that runs in production without -D', async () => {
    const cause = Object.assign(
      new Error("Cannot find package 'some-package' imported from /app"),
      { code: 'ERR_MODULE_NOT_FOUND' },
    );

    await expect(
      importOptional('some-package', () => Promise.reject(cause), 'The thing', {
        dev: false,
      }),
    ).rejects.toThrow('Add it to your app: pnpm add some-package');
  });

  test.each([
    // Another package is missing, and the path has the name in it
    Object.assign(
      new Error(
        "Cannot find package 'other' imported from /app/node_modules/some-package/index.js",
      ),
      { code: 'ERR_MODULE_NOT_FOUND' },
    ),
    // The package is installed, but a file inside it is missing
    Object.assign(
      new Error(
        "Cannot find module '/app/node_modules/some-package/lib.js' imported from /app/node_modules/some-package/index.js",
      ),
      { code: 'ERR_MODULE_NOT_FOUND' },
    ),
    new Error('some-package failed to start'),
    undefined,
  ])('rethrows other errors', async (error) => {
    await expect(
      importOptional('some-package', () => Promise.reject(error), 'The thing'),
    ).rejects.toBe(error);
  });
});
