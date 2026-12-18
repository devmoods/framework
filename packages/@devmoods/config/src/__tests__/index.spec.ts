import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  define,
  t,
  loadConfig,
  config,
  type ConfigFromDefs,
  resetConfig,
  merge,
  overrideConfig,
  loadEnvFiles,
} from '../index.js';

declare module '../index.js' {
  interface Config extends ConfigFromDefs<typeof cfg> {}
}

const appConfig = define({
  NODE_ENV: t.string(),
  PORT: t.number(3000),
  NUMBER: t.number(),
  HAS_FEATURE_A: t.boolean(false),
  HAS_FEATURE_B: t.boolean(true),
  AUTH_COOKIE_SAME_SITE: t.enum(['strict', 'lax', 'none'], 'none'),
});

const libConfig = define({
  POSTGRES_URL: t.string(),
});

const cfg = merge(appConfig, libConfig);

beforeEach(() => {
  resetConfig();
});

test('config', () => {
  expect(() => config.NODE_ENV).toThrow();
  expect(Object.keys(config)).toEqual([]);

  // oxlint-disable-next-line no-prototype-builtins
  expect(() => config.hasOwnProperty('NODE_ENV')).toThrow();

  loadConfig(cfg, {});

  // oxlint-disable-next-line no-prototype-builtins
  expect(config.hasOwnProperty('NODE_ENV')).toEqual(true);

  expect(config.NODE_ENV).toEqual('');
  expect(config.PORT).toEqual(3000);
  expect(config.NUMBER).toEqual(NaN);

  expect(JSON.parse(JSON.stringify(config))).toEqual({
    NODE_ENV: '',
    PORT: 3000,
    NUMBER: null,
    AUTH_COOKIE_SAME_SITE: 'none',
    HAS_FEATURE_A: false,
    HAS_FEATURE_B: true,
    POSTGRES_URL: '',
  });
});

test('resetConfig', () => {
  expect(() =>
    loadConfig(cfg, {
      AUTH_COOKIE_SAME_SITE: 'invalid',
    }),
  ).toThrow(
    'Config AUTH_COOKIE_SAME_SITE (AUTH_COOKIE_SAME_SITE): Expected one of strict, lax, none, got "invalid"',
  );

  expect(() =>
    loadConfig(cfg, {
      PORT: 'invalid',
    }),
  ).toThrow('Config PORT (PORT): Expected number, got "invalid"');

  expect(() =>
    loadConfig(cfg, {
      HAS_FEATURE_A: 'invalid',
    }),
  ).toThrow(
    'Config HAS_FEATURE_A (HAS_FEATURE_A): Expected boolean, got "invalid"',
  );

  loadConfig(cfg, {
    PORT: '4000',
    HAS_FEATURE_A: 'yes',
    HAS_FEATURE_B: 'no',
    AUTH_COOKIE_SAME_SITE: 'lax',
  });
  expect(config.PORT).toEqual(4000);
  expect(config.HAS_FEATURE_A).toEqual(true);
  expect(config.HAS_FEATURE_B).toEqual(false);
  expect(config.AUTH_COOKIE_SAME_SITE).toEqual('lax');
});

test('loadConfig reports all invalid variables in one error', () => {
  let error: unknown;
  try {
    loadConfig(cfg, {
      PORT: 'invalid',
      HAS_FEATURE_A: 'maybe',
      AUTH_COOKIE_SAME_SITE: 'invalid',
    });
  } catch (e) {
    error = e;
  }

  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors.map((e) => e.message)).toEqual([
    'Expected number, got "invalid"',
    'Expected boolean, got "maybe"',
    'Expected one of strict, lax, none, got "invalid"',
  ]);
  expect((error as Error).message).toEqual(
    [
      '3 config variables are invalid:',
      'Config PORT (PORT): Expected number, got "invalid"',
      'Config HAS_FEATURE_A (HAS_FEATURE_A): Expected boolean, got "maybe"',
      'Config AUTH_COOKIE_SAME_SITE (AUTH_COOKIE_SAME_SITE): Expected one of strict, lax, none, got "invalid"',
    ].join('\n'),
  );
  expect(() => config.PORT).toThrow('access before init');
});

test('loadConfig keeps the parser error as cause for one bad variable', () => {
  let error: any;
  try {
    loadConfig(cfg, { PORT: 'invalid' });
  } catch (e) {
    error = e;
  }
  expect(error).not.toBeInstanceOf(AggregateError);
  expect(error.message).toEqual(
    'Config PORT (PORT): Expected number, got "invalid"',
  );
  expect(error.cause).toBeInstanceOf(Error);
  expect(error.cause.message).toEqual('Expected number, got "invalid"');
});

test('loadConfig keeps the old config when it fails', () => {
  loadConfig(cfg, { PORT: '4000' });
  expect(() => loadConfig(cfg, { PORT: 'invalid', NUMBER: 'x' })).toThrow(
    '2 config variables are invalid',
  );
  expect(config.PORT).toEqual(4000);
});

test('loadConfig uses env names and leaves out the raw value', () => {
  const defs = define<{ SECRET: string; OTHER: string }>({
    SECRET: {
      env: 'MY_SECRET',
      parse: () => {
        throw new Error('Too short');
      },
    },
    OTHER: {
      parse: () => {
        throw 'not an Error';
      },
    },
  });

  expect(() =>
    loadConfig(defs as any, { MY_SECRET: 'hunter2', OTHER: 'x' }),
  ).toThrow(
    [
      '2 config variables are invalid:',
      'Config SECRET (MY_SECRET): Too short',
      'Config OTHER (OTHER): not an Error',
    ].join('\n'),
  );
  expect(() =>
    loadConfig(defs as any, { MY_SECRET: 'hunter2', OTHER: 'x' }),
  ).not.toThrow('hunter2');
});

test('proxy behaviour', () => {
  expect('NODE_ENV' in config).toEqual(false);
  expect(Object.getOwnPropertyDescriptor(config, 'NODE_ENV')).toEqual(
    undefined,
  );

  loadConfig(cfg);
  expect('NODE_ENV' in config).toEqual(true);
  expect(Object.getOwnPropertyDescriptor(config, 'NODE_ENV')).toEqual({
    configurable: true,
    enumerable: true,
    writable: false,
    value: 'test',
  });
  expect(Object.getOwnPropertyDescriptor(config, 'INVALID')).toEqual(undefined);
});

test('overrideConfig', () => {
  loadConfig(cfg);
  expect(config.NODE_ENV).toEqual('test');
  const reset = overrideConfig({
    NODE_ENV: 'production',
  });
  expect(config.NODE_ENV).toEqual('production');
  reset();
  expect(config.NODE_ENV).toEqual('test');
});

test('access before init says what to do', () => {
  expect(() => config.PORT).toThrow(
    '@devmoods/config: access before init (tried "PORT"). Call loadConfig() first. If you do, two copies of @devmoods/config may be installed (see "npm ls @devmoods/config").',
  );
});

test('access before init says when another copy is loaded', async () => {
  // A new instance of the module, like a second installed copy
  vi.resetModules();
  const other = await import('../index.js');
  expect(other.config === config).toBe(false);

  other.loadConfig(cfg, {});
  try {
    expect(() => config.PORT).toThrow(
      'access before init (tried "PORT"). loadConfig() was called on another copy of @devmoods/config. Install one copy only',
    );
    expect(other.config.PORT).toEqual(3000);
  } finally {
    other.resetConfig();
  }
  expect(() => config.PORT).toThrow('Call loadConfig() first.');
});

describe('loadEnvFiles', () => {
  const cwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'devmoods-config-'));
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    delete process.env.LOAD_ENV_FILES_A;
    delete process.env.LOAD_ENV_FILES_B;
  });

  test('reads .env.test under Vitest, and not .env', () => {
    vi.stubEnv('VITEST', 'true');
    writeFileSync('.env', 'LOAD_ENV_FILES_A=dev\n');
    writeFileSync('.env.test', 'LOAD_ENV_FILES_B=test\n');
    loadEnvFiles();
    expect(process.env.LOAD_ENV_FILES_A).toBeUndefined();
    expect(process.env.LOAD_ENV_FILES_B).toBe('test');
  });

  test('throws under Vitest when .env.test is missing', () => {
    vi.stubEnv('VITEST', 'true');
    writeFileSync('.env', 'LOAD_ENV_FILES_A=dev\n');
    expect(() => loadEnvFiles()).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
    expect(process.env.LOAD_ENV_FILES_A).toBeUndefined();
  });

  test('reads .env outside Vitest, and not .env.test', () => {
    vi.stubEnv('VITEST', undefined);
    writeFileSync('.env', 'LOAD_ENV_FILES_A=dev\n');
    writeFileSync('.env.test', 'LOAD_ENV_FILES_B=test\n');
    loadEnvFiles();
    expect(process.env.LOAD_ENV_FILES_A).toBe('dev');
    expect(process.env.LOAD_ENV_FILES_B).toBeUndefined();
  });

  test('does nothing outside Vitest when .env is missing', () => {
    vi.stubEnv('VITEST', undefined);
    expect(() => loadEnvFiles()).not.toThrow();
  });

  test('throws other errors than a missing .env', () => {
    vi.stubEnv('VITEST', undefined);
    // A folder, so it is there but cannot be read
    mkdirSync('.env');
    expect(() => loadEnvFiles()).toThrow("'.env'");
  });

  test('keeps variables that are set already', () => {
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('LOAD_ENV_FILES_A', 'shell');
    writeFileSync('.env', 'LOAD_ENV_FILES_A=dev\nLOAD_ENV_FILES_B=dev\n');
    loadEnvFiles();
    expect(process.env.LOAD_ENV_FILES_A).toBe('shell');
    expect(process.env.LOAD_ENV_FILES_B).toBe('dev');
  });
});
