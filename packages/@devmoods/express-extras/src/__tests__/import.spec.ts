import {
  config as configProxy,
  loadConfig,
  resetConfig,
} from '@devmoods/config';

import { config } from '../config.js';

// Tools such as Vite plugins and code generators import server code without
// loading the config. The modules must not read it at import.
afterEach(() => {
  loadConfig(config);
});

test.each([
  '../index.js',
  '../client.js',
  '../config.js',
  '../vite/index.js',
  '../vite/ssr.js',
  '../vite/types.js',
  '../vitest/index.js',
])('imports %s without the config', async (path) => {
  resetConfig();
  vi.resetModules();

  expect(() => configProxy.LOG_LEVEL).toThrow('access before init');

  await expect(import(path)).resolves.toBeDefined();
});

test('a logger reads LOG_LEVEL when it logs', async () => {
  resetConfig();
  vi.resetModules();
  const { createLoggerFactory, getLogger } = await import('../logger.js');
  const logger = getLogger('import-spec');
  const factoryLogger = createLoggerFactory().getLogger();

  expect(() => logger.info('hello')).toThrow('access before init');
  expect(() => factoryLogger.info('hello')).toThrow('access before init');
});

// Optional peer dependencies: an app that does not use them does not need
// them installed.
test.each(['faktory-worker', 'arktype'])(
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
