// To be augmented by apps and libs
export interface Config {}

type Resolved<T> = { readonly [K in keyof T]: T[K] };

let _loaded = false;
let _config: any = null;

export type Parser<T> = (raw: string | undefined) => T;
export interface Def<T> {
  parse: Parser<T>;
  env?: string;
  description?: string;
}
export type Defs<T> = { [K in keyof T]-?: Def<T[K]> };

export type ConfigFromDefs<Ds> = {
  [K in keyof Ds]: Ds[K] extends Def<infer V> ? V : never;
};

export const t = {
  string: (defaultValue?: string) =>
    ({ parse: (raw?: string) => raw ?? defaultValue ?? '' }) as Def<string>,
  number: (defaultValue?: number) =>
    ({
      parse: (raw?: string) => {
        if (raw == null || raw.trim() === '') {
          return Number(defaultValue);
        }
        const n = Number(raw);
        if (Number.isNaN(n)) {
          throw new Error(`Expected number, got "${raw}"`);
        }
        return n;
      },
    }) as Def<number>,
  boolean: (defaultValue?: boolean) =>
    ({
      parse: (raw?: string) => {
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
    }) as Def<boolean>,
  enum: <U extends readonly string[]>(values: U, defaultValue?: U[number]) =>
    ({
      parse: (raw?: string) => {
        if (raw) {
          if (!values.includes(raw as U[number])) {
            throw new Error(
              `Expected one of ${values.join(', ')}, got "${raw}"`,
            );
          }
          return raw as U[number];
        }
        return defaultValue;
      },
    }) as Def<U[number]>,
};

export function define<TShape extends Record<string, any>>(defs: Defs<TShape>) {
  return defs;
}

// Merge helper that keeps types
export function merge<TA, TB>(a: Defs<TA>, b: Defs<TB>): Defs<TA & TB>;
export function merge<TA, TB, TC>(
  a: Defs<TA>,
  b: Defs<TB>,
  c: Defs<TC>,
): Defs<TA & TB & TC>;
export function merge(...all: any[]) {
  return Object.assign({}, ...all);
}

export function loadConfig<T extends Config>(
  defs: Defs<T>,
  source: Record<string, any> = process.env,
) {
  const out: any = {};
  const errors: string[] = [];
  const causes: unknown[] = [];
  for (const key of Object.keys(defs) as (keyof T)[]) {
    const d = defs[key];
    const envName = d.env ?? (key as string);
    const raw = source[envName];

    try {
      out[key] = d.parse(raw);
    } catch (e) {
      // Don't add the raw value here (it may be a secret). Parsers decide
      // what their own message contains.
      const message = e instanceof Error ? e.message : String(e);
      errors.push(`Config ${String(key)} (${envName}): ${message}`);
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

  _config = Object.freeze(out);
  _loaded = true;
  return _config as Resolved<T>;
}

export function resetConfig() {
  _loaded = false;
  _config = null;
}

export function overrideConfig(config: Partial<Config>) {
  const originalConfig = _config;
  _config = Object.assign({}, originalConfig, config);
  return () => {
    _config = originalConfig;
  };
}

export const config: Readonly<Resolved<Config>> = new Proxy(
  {},
  {
    get(_, prop: string) {
      if (!_loaded) {
        throw new Error(
          `@devmoods/config: access before init (tried "${prop}")`,
        );
      }
      return _config[prop];
    },
    ownKeys() {
      if (!_loaded) {
        return [];
      }
      return Reflect.ownKeys(_config);
    },
    getOwnPropertyDescriptor(_, prop) {
      if (!_loaded) {
        return undefined;
      }
      // Check if property exists in the actual config
      if (prop in _config) {
        return {
          configurable: true,
          enumerable: true,
          writable: false,
          value: _config[prop],
        };
      }
      return undefined;
    },
    has(_, prop) {
      if (!_loaded) {
        return false;
      }
      return prop in _config;
    },
  },
);
