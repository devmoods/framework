import { registerHooks } from 'node:module';

// Only the code generator and asCli() use these. An app that does not use
// them does not load them.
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

test('resolves sql-formatter only on the first call to formatSql()', async () => {
  // vi.doMock() does not intercept createRequire().
  let resolutions = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'sql-formatter') {
        resolutions++;
      }
      return next(specifier, context);
    },
  });

  try {
    const { sql, formatSql } = await import('../index.js');
    const statement = sql`select ${1}`;

    expect(resolutions).toBe(0);

    formatSql(statement);
    formatSql(statement);

    expect(resolutions).toBe(1);
  } finally {
    hooks.deregister();
  }
});
