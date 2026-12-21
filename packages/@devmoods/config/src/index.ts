// To be augmented by apps and libs
export interface Config {}

type Resolved<T> = { readonly [K in keyof T]: T[K] };

type Values = Readonly<Record<string, unknown>>;

/** The variables that `loadConfig()` reads, like `process.env`. */
export type Env = Readonly<Record<string, string | undefined>>;

interface ConfigState {
  loaded: boolean;
  /** What `config` reads: the loaded config with the overrides on top. */
  config: Values | null;
  /** The config from the last `loadConfig()`. */
  base: Values | null;
  /** The values from `overrideConfig()` that are not disposed, oldest first. */
  overrides: Values[];
}

// The state is on globalThis, so all copies of this module in the process
// share it: the copy a library imports reads the config the app loaded. A
// later version that changes this object must still read one made here.
const state: ConfigState = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('@devmoods/config/state')
] ??= {
  loaded: false,
  config: null,
  base: null,
  overrides: [],
}) as ConfigState;

// Copies of 0.5.0 and older keep their own state, and add a function here
// that says if loadConfig() was called on them. Add one too, so the error of
// such a copy can say that loadConfig() was called on this one.
const oldCopies: Set<() => boolean> = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('@devmoods/config/copies')
] ??= new Set()) as Set<() => boolean>;
oldCopies.add(() => state.loaded);

function accessBeforeInit(prop: string | symbol) {
  // The functions of the new copies give false too: the shared state is not
  // loaded when this runs.
  const oldLoaded = [...oldCopies].some((loaded) => loaded());
  const hint = oldLoaded
    ? 'loadConfig() was called on an old copy of @devmoods/config (0.5.0 or older), which has its own config. Install one copy only: add @devmoods/config to the dependencies of your app with a version the libraries accept (see "npm ls @devmoods/config").'
    : 'Call loadConfig() first.';
  return new Error(
    `@devmoods/config: access before init (tried "${String(prop)}"). ${hint}`,
  );
}

export type Parser<T> = (raw: string | undefined) => T;
export interface Def<T> {
  parse: Parser<T>;
  env?: string;
  description?: string;
  /**
   * `loadConfig()` throws when the variable is missing or blank. A function
   * gets the variables, and says if it is required. Set by `t.required()`.
   */
  required?: boolean | ((env: Env) => boolean);
}
export type Defs<T> = { [K in keyof T]-?: Def<T[K]> };

export type ConfigFromDefs<Ds> = {
  [K in keyof Ds]: Ds[K] extends Def<infer V> ? V : never;
};

export interface RequiredOptions {
  /**
   * Require the variable only when this gives `true`, like
   * `(env) => env.NODE_ENV === 'production'`. Else the parser gives its
   * default for a missing value, so the type does not change.
   */
  when: (env: Env) => boolean;
}

const isBlank = (raw: unknown) =>
  typeof raw === 'string' ? raw.trim() === '' : raw == null;

function string(defaultValue?: string): Def<string> {
  return { parse: (raw) => raw ?? defaultValue ?? '' };
}

function number(): Def<number | undefined>;
function number(defaultValue: number): Def<number>;
function number(defaultValue?: number): Def<number | undefined> {
  return {
    parse: (raw) => {
      if (raw == null || raw.trim() === '') {
        return defaultValue;
      }
      const n = Number(raw);
      if (Number.isNaN(n)) {
        throw new Error(`Expected number, got "${raw}"`);
      }
      return n;
    },
  };
}

function boolean(defaultValue?: boolean): Def<boolean> {
  return {
    parse: (raw) => {
      if (raw == null) {
        return Boolean(defaultValue);
      }
      const v = raw.toLowerCase();
      if (['1', 'true', 'yes', 'y', 'on'].includes(v)) {
        return true;
      }
      if (['0', 'false', 'no', 'n', 'off'].includes(v)) {
        return false;
      }
      throw new Error(`Expected boolean, got "${raw}"`);
    },
  };
}

function enumOf<const U extends readonly string[]>(
  values: U,
): Def<U[number] | undefined>;
function enumOf<const U extends readonly string[]>(
  values: U,
  defaultValue: NoInfer<U[number]>,
): Def<U[number]>;
function enumOf<const U extends readonly string[]>(
  values: U,
  defaultValue?: U[number],
): Def<U[number] | undefined> {
  return {
    parse: (raw) => {
      if (raw) {
        if (!values.includes(raw as U[number])) {
          throw new Error(`Expected one of ${values.join(', ')}, got "${raw}"`);
        }
        return raw as U[number];
      }
      return defaultValue;
    },
  };
}

function required<T>(def: Def<T>): Def<Exclude<T, undefined>>;
function required<T>(def: Def<T>, options: RequiredOptions): Def<T>;
function required<T>(def: Def<T>, options?: RequiredOptions): Def<T> {
  return { ...def, required: options?.when ?? true };
}

export const t = {
  /** A string, or the default (`''` without one) when missing. */
  string,
  /**
   * A number, or the default when missing or blank (`undefined` without
   * one). Throws when the value is not a number.
   */
  number,
  /** A boolean, or the default (`false` without one) when missing. */
  boolean,
  /**
   * One of `values`, or the default when missing or empty (`undefined`
   * without one).
   */
  enum: enumOf,
  /**
   * Make `loadConfig()` throw `Required value is missing` when the variable
   * is missing or blank. Without `when` the type has no `undefined`.
   */
  required,
};

export function define<TShape extends Record<string, unknown>>(
  defs: Defs<TShape>,
) {
  return defs;
}

// Merge helper that keeps types
export function merge<TA, TB>(a: Defs<TA>, b: Defs<TB>): Defs<TA & TB>;
export function merge<TA, TB, TC>(
  a: Defs<TA>,
  b: Defs<TB>,
  c: Defs<TC>,
): Defs<TA & TB & TC>;
export function merge(...all: object[]) {
  return Object.assign({}, ...all);
}

function parseVariable<T>(def: Def<T>, raw: string | undefined, env: Env) {
  const isRequired =
    typeof def.required === 'function' ? def.required(env) : def.required;
  if (isRequired && isBlank(raw)) {
    throw new Error('Required value is missing');
  }
  const value = def.parse(raw);
  // A parser that gives undefined for a value would break the type of
  // t.required() without `when`.
  if (def.required === true && value === undefined) {
    throw new Error('Required value is missing');
  }
  return value;
}

export function loadConfig<T extends Config>(
  defs: Defs<T>,
  source: Env = process.env,
) {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  const causes: unknown[] = [];

  for (const key of Object.keys(defs) as (keyof T & string)[]) {
    const d = defs[key];
    const envName = d.env ?? key;

    try {
      out[key] = parseVariable(d, source[envName], source);
    } catch (e) {
      // Don't add the raw value here (it may be a secret). Parsers decide
      // what their own message contains.
      const message = e instanceof Error ? e.message : String(e);
      errors.push(`Config ${key} (${envName}): ${message}`);
      causes.push(e);
    }
  }

  if (errors.length === 1) {
    throw new Error(errors[0], { cause: causes[0] });
  }
  if (errors.length > 1) {
    throw new AggregateError(
      causes,
      `${errors.length} config variables are invalid:\n${errors.join('\n')}`,
    );
  }

  const loaded = Object.freeze(out);
  state.base = loaded;
  state.overrides = [];
  state.config = loaded;
  state.loaded = true;
  return loaded as Resolved<T>;
}

/**
 * Puts the variables from the env file in the current folder in
 * `process.env`. Under Vitest (`VITEST` is set) it reads `.env.test`, and
 * throws when it is missing. Else it reads `.env` if it is there: in
 * production the variables come from the environment. Variables that are
 * set already win, and `${VAR}` is not expanded, like with `dotenv`.
 *
 * Call it before `loadConfig()`.
 */
export function loadEnvFiles() {
  if (process.env.VITEST) {
    process.loadEnvFile('.env.test');
    return;
  }
  try {
    process.loadEnvFile('.env');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

export function resetConfig() {
  state.loaded = false;
  state.config = null;
  state.base = null;
  state.overrides = [];
}

/**
 * Change config values until the returned function is called, like in a
 * test. Overrides can be disposed in any order. `loadConfig()` and
 * `resetConfig()` drop them, and their functions do nothing after that.
 */
export function overrideConfig(values: Partial<Config>) {
  if (!state.loaded) {
    throw new Error(
      '@devmoods/config: overrideConfig() before loadConfig(). Call loadConfig() first.',
    );
  }
  // A copy, so each override is its own, even with the same object
  const override: Values = { ...values };
  state.overrides.push(override);
  applyOverrides();
  return () => {
    const index = state.overrides.indexOf(override);
    if (index === -1) {
      return;
    }
    state.overrides.splice(index, 1);
    applyOverrides();
  };
}

function applyOverrides() {
  state.config = Object.freeze(
    Object.assign({}, state.base, ...state.overrides),
  );
}

function current(prop: string | symbol): Values {
  // config is set when loaded is true, and null when it is false
  if (!state.config) {
    throw accessBeforeInit(prop);
  }
  return state.config;
}

export const config: Readonly<Resolved<Config>> = new Proxy(
  {},
  {
    get(_, prop) {
      return Reflect.get(current(prop), prop);
    },
    ownKeys() {
      if (!state.config) {
        return [];
      }
      return Reflect.ownKeys(state.config);
    },
    getOwnPropertyDescriptor(_, prop) {
      if (!state.config || !Object.hasOwn(state.config, prop)) {
        return undefined;
      }
      return {
        configurable: true,
        enumerable: true,
        writable: false,
        value: state.config[prop as string],
      };
    },
    has(_, prop) {
      if (!state.config) {
        return false;
      }
      return prop in state.config;
    },
  },
);
