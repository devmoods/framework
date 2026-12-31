import { registerHooks } from 'node:module';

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

test.each(['redis', 'ajv'])('resolves %s only on first use', async (name) => {
  // vi.doMock() does not intercept createRequire().
  let resolutions = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === name) {
        resolutions++;
      }
      return next(specifier, context);
    },
  });

  try {
    vi.resetModules();
    const { createRedis, jsonSchema } = await import('../index.js');
    const create =
      name === 'redis' ? createRedis : () => jsonSchema({ type: 'string' });

    expect(resolutions).toBe(0);

    create();
    create();

    expect(resolutions).toBe(1);
  } finally {
    hooks.deregister();
  }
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

// Keep optional peers, Redis and Ajv out of the main import.
test.each(['faktory-worker', 'arktype', 'redis', 'ajv'])(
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
