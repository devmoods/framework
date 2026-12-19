import type * as ImportOptional from '../importOptional.js';

// Only the code generator and asCli() use these. An app that does not need
// them installed.
test.each(['pg-structure', 'pg-structure/dist/main.js', 'commander', 'chalk'])(
  'imports ../index.js without loading %s',
  async (name) => {
    vi.resetModules();
    vi.doMock(name, () => {
      throw new Error(`${name} was loaded`);
    });
    try {
      await expect(import('../index.js')).resolves.toBeDefined();
    } finally {
      vi.doUnmock(name);
      vi.resetModules();
    }
  },
);

test('generateDatabaseTypes() says to install pg-structure, before it connects', async () => {
  vi.resetModules();
  vi.doMock('../importOptional.js', async (importOriginal) => {
    const { importOptional } = await importOriginal<typeof ImportOptional>();
    return {
      importOptional: (name: string, _load: unknown, usedFor: string) =>
        importOptional(
          name,
          async () => {
            throw Object.assign(
              new Error(`Cannot find package '${name}' imported from /app`),
              { code: 'ERR_MODULE_NOT_FOUND' },
            );
          },
          usedFor,
        ),
    };
  });
  const connect = vi.fn();
  vi.doMock('../postgres.js', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createPostgres: connect,
  }));
  try {
    const { generateDatabaseTypes } = await import('../ts-generator.js');
    await expect(
      generateDatabaseTypes({
        outputPath: 'unused.ts',
        connectionString: 'postgres://localhost/unused',
      }),
    ).rejects.toThrow(
      'generateDatabaseTypes() needs the package "pg-structure", but it is not installed. Add it to your app: pnpm add -D pg-structure',
    );
    expect(connect).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../importOptional.js');
    vi.doUnmock('../postgres.js');
    vi.resetModules();
  }
});
