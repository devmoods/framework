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
  expect(config.NUMBER).toBeUndefined();

  expect(JSON.parse(JSON.stringify(config))).toEqual({
    NODE_ENV: '',
    PORT: 3000,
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

test('overrideConfig freezes the config', () => {
  loadConfig(cfg, {});
  const reset = overrideConfig({ PORT: 4000 });
  const state = (globalThis as any)[Symbol.for('@devmoods/config/state')];

  expect(state.config.PORT).toEqual(4000);
  expect(Object.isFrozen(state.config)).toBe(true);
  expect(() => {
    // @ts-expect-error config is read-only
    config.PORT = 5000;
  }).toThrow(TypeError);
  expect(config.PORT).toEqual(4000);

  reset();

  expect(config.PORT).toEqual(3000);
});

test('overrideConfig throws before loadConfig', () => {
  expect(() => overrideConfig({ PORT: 4000 })).toThrow(
    '@devmoods/config: overrideConfig() before loadConfig(). Call loadConfig() first.',
  );
  expect(() => config.PORT).toThrow('access before init');
});

test('overrideConfig can be disposed in any order, and twice', () => {
  loadConfig(cfg, {});
  const values = { PORT: 4000 };
  const first = overrideConfig(values);
  const second = overrideConfig({ PORT: 5000, NODE_ENV: 'production' });
  const third = overrideConfig(values);

  expect(config.PORT).toEqual(4000);
  expect(config.NODE_ENV).toEqual('production');

  second();

  expect(config.PORT).toEqual(4000);
  expect(config.NODE_ENV).toEqual('');

  first();
  first();

  expect(config.PORT).toEqual(4000);

  third();

  expect(config.PORT).toEqual(3000);

  third();

  expect(config.PORT).toEqual(3000);
});

test('loadConfig and resetConfig drop the overrides', () => {
  loadConfig(cfg, {});
  const reset = overrideConfig({ PORT: 4000 });
  loadConfig(cfg, { PORT: '5000' });

  expect(config.PORT).toEqual(5000);

  reset();

  expect(config.PORT).toEqual(5000);

  const resetAgain = overrideConfig({ PORT: 4000 });
  resetConfig();
  resetAgain();

  expect(() => config.PORT).toThrow('access before init');
});

test('access before init says what to do', () => {
  expect(() => config.PORT).toThrow(
    '@devmoods/config: access before init (tried "PORT"). Call loadConfig() first.',
  );
});

test('two copies of the module share the config', async () => {
  // A new instance of the module, like a second installed copy
  vi.resetModules();
  const other = await import('../index.js');

  expect(other.config === config).toBe(false);

  other.loadConfig(cfg, {});

  expect(config.PORT).toEqual(3000);

  const reset = overrideConfig({ PORT: 4000 });

  expect(other.config.PORT).toEqual(4000);

  reset();

  expect(other.config.PORT).toEqual(3000);

  other.resetConfig();

  expect(() => config.PORT).toThrow('Call loadConfig() first.');
});

test('access before init says when an old copy is loaded', () => {
  // Copies of 0.5.0 and older add a function that says if they are loaded
  const copies: Set<() => boolean> = (globalThis as any)[
    Symbol.for('@devmoods/config/copies')
  ];
  const oldCopy = () => true;
  copies.add(oldCopy);
  try {
    expect(() => config.PORT).toThrow(
      'access before init (tried "PORT"). loadConfig() was called on an old copy of @devmoods/config (0.5.0 or older), which has its own config. Install one copy only',
    );
  } finally {
    copies.delete(oldCopy);
  }

  // And this copy tells an old copy when it is loaded
  expect([...copies].some((isLoaded) => isLoaded())).toBe(false);

  loadConfig(cfg, {});

  expect([...copies].some((isLoaded) => isLoaded())).toBe(true);
});

describe('parsers without a default', () => {
  const defs = define({
    NUMBER: t.number(),
    MODE: t.enum(['a', 'b']),
    NAME: t.string(),
    FLAG: t.boolean(),
  });

  test.each([{}, { NUMBER: '', MODE: '', NAME: undefined, FLAG: undefined }])(
    'give undefined for number and enum: %o',
    (source) => {
      expect(loadConfig(defs as any, source)).toEqual({
        NUMBER: undefined,
        MODE: undefined,
        NAME: '',
        FLAG: false,
      });
    },
  );

  test('a blank number is missing', () => {
    expect(loadConfig(defs as any, { NUMBER: '  ' })).toMatchObject({
      NUMBER: undefined,
    });
  });

  test('parse values', () => {
    expect(
      loadConfig(defs as any, { NUMBER: '0', MODE: 'b', NAME: 'x', FLAG: '1' }),
    ).toEqual({ NUMBER: 0, MODE: 'b', NAME: 'x', FLAG: true });
  });
});

describe('t.required', () => {
  const defs = define({
    SECRET: t.required(t.string()),
    PORT: t.required(t.number()),
    MODE: t.required(t.enum(['a', 'b'])),
    WITH_DEFAULT: t.required(t.number(3000)),
  });
  const valid = { SECRET: 's3cret', PORT: '0', MODE: 'a', WITH_DEFAULT: '1' };

  test('parses present values', () => {
    expect(loadConfig(defs as any, valid)).toEqual({
      SECRET: 's3cret',
      PORT: 0,
      MODE: 'a',
      WITH_DEFAULT: 1,
    });
    expect(defs.SECRET.required).toBe(true);
  });

  test.each([undefined, '', '   ', '\t\n'])(
    'throws for a missing or blank value: %j',
    (raw) => {
      expect(() => loadConfig(defs as any, { ...valid, SECRET: raw })).toThrow(
        'Config SECRET (SECRET): Required value is missing',
      );
    },
  );

  test('the default does not count', () => {
    expect(() =>
      loadConfig(defs as any, { ...valid, WITH_DEFAULT: undefined }),
    ).toThrow('Config WITH_DEFAULT (WITH_DEFAULT): Required value is missing');
  });

  test('reports all missing and invalid variables in one error', () => {
    let error: unknown;
    try {
      loadConfig(defs as any, { SECRET: ' ', MODE: 'c' });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toEqual(
      [
        '4 config variables are invalid:',
        'Config SECRET (SECRET): Required value is missing',
        'Config PORT (PORT): Required value is missing',
        'Config MODE (MODE): Expected one of a, b, got "c"',
        'Config WITH_DEFAULT (WITH_DEFAULT): Required value is missing',
      ].join('\n'),
    );
    expect(() => config.SECRET).toThrow('access before init');
  });

  test('uses the env name and keeps the other fields', () => {
    const named = define({
      SECRET: t.required({ ...t.string(), env: 'MY_SECRET', description: 'x' }),
    });

    expect(named.SECRET).toMatchObject({ env: 'MY_SECRET', description: 'x' });
    expect(() => loadConfig(named as any, { SECRET: 'wrong' })).toThrow(
      'Config SECRET (MY_SECRET): Required value is missing',
    );
    expect(loadConfig(named as any, { MY_SECRET: 'right' })).toEqual({
      SECRET: 'right',
    });
  });

  test('throws when the parser gives undefined for a value', () => {
    const odd = define({
      ODD: t.required<string | undefined>({ parse: () => undefined }),
    });

    expect(() => loadConfig(odd as any, { ODD: 'x' })).toThrow(
      'Config ODD (ODD): Required value is missing',
    );
  });

  test('takes a value that is not a string', () => {
    const odd = define({ ODD: t.required({ parse: (raw) => raw }) });

    expect(loadConfig(odd as any, { ODD: 1 } as any)).toEqual({ ODD: 1 });
  });

  describe('when', () => {
    const when = vi.fn((env) => env.NODE_ENV === 'production');
    const conditional = define({
      SECRET: t.required(t.string(), { when }),
      PORT: t.required(t.number(3000), { when }),
    });

    test('requires the value when it gives true', () => {
      const source = { NODE_ENV: 'production', PORT: ' ' };

      expect(() => loadConfig(conditional as any, source)).toThrow(
        [
          '2 config variables are invalid:',
          'Config SECRET (SECRET): Required value is missing',
          'Config PORT (PORT): Required value is missing',
        ].join('\n'),
      );
      expect(when).toHaveBeenCalledWith(source);
    });

    test('gives the default when it gives false', () => {
      expect(loadConfig(conditional as any, { NODE_ENV: 'test' })).toEqual({
        SECRET: '',
        PORT: 3000,
      });
    });

    test('parses the value when it is there', () => {
      expect(
        loadConfig(conditional as any, {
          NODE_ENV: 'production',
          SECRET: 'x',
          PORT: '1',
        }),
      ).toEqual({ SECRET: 'x', PORT: 1 });
    });

    test('an error from it is reported like a parser error', () => {
      const failing = define({
        SECRET: t.required(t.string(), {
          when: () => {
            throw new Error('Bad check');
          },
        }),
      });

      expect(() => loadConfig(failing as any, {})).toThrow(
        'Config SECRET (SECRET): Bad check',
      );
    });
  });
});

test('proxy has no inherited properties of its own', () => {
  loadConfig(cfg, {});

  expect(Object.getOwnPropertyDescriptor(config, 'toString')).toBeUndefined();
  expect(Object.isFrozen(config)).toBe(false);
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
