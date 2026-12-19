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
