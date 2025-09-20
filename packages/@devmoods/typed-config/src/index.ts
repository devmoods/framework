// To be augmented by apps and libs
export interface Config {}

type Resolved<T> = { readonly [K in keyof T]: T[K] };

let _loaded = false;
let _config: any = null;

export type Parser<T> = (raw: string | undefined) => T;
export interface Def<T> {
  parse: Parser<T>;
  default?: T;
  required?: boolean;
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
          return defaultValue ?? NaN;
        }
        const n = Number(raw);
        if (Number.isNaN(n)) {
          throw new Error(`Expected number, got "${raw}"`);
        }
        return n;
      },
    }) as Def<number>,
  int: (defaultValue?: number) =>
    ({
      parse: (raw?: string) => {
        if (raw == null || raw.trim() === '') {
          return defaultValue ?? NaN;
        }
        const n = Number(raw);
        if (!Number.isInteger(n)) {
          throw new Error(`Expected int, got "${raw}"`);
        }
        return n;
      },
    }) as Def<number>,
  boolean: (defaultValue?: boolean) =>
    ({
      parse: (raw?: string) => {
        if (raw == null) {
          return defaultValue ?? false;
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
  json: <T>(defaultValue?: T) =>
    ({
      parse: (raw?: string) => {
        if (!raw) {
          if (defaultValue) {
            return defaultValue;
          }
          throw new Error(`Expected JSON`);
        }
        return JSON.parse(raw) as T;
      },
    }) as Def<T>,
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

export const withDefault = <T>(d: Def<T>, value: T): Def<T> => ({
  ...d,
  default: value,
});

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
  for (const key of Object.keys(defs) as (keyof T)[]) {
    const d = defs[key];
    const envName = d.env ?? (key as string);
    const raw = source[envName];

    let val: any;
    try {
      if (raw == null || raw === '') {
        if ('default' in d) {
          val = d.default;
        } else if (d.required) {
          throw new Error(`Missing required: ${envName}`);
        } else {
          val = d.parse(raw);
        } // let parser decide (e.g., boolean default false)
      } else {
        val = d.parse(raw);
      }
    } catch (e: any) {
      throw new Error(`Config ${String(key)} (${envName}): ${e.message}`);
    }
    out[key] = val;
  }

  _config = Object.freeze(out);
  _loaded = true;
  return _config as Resolved<T>;
}

export const config: Readonly<Resolved<Config>> = new Proxy(
  {},
  {
    get(_, prop: string) {
      if (!_loaded) {
        throw new Error(
          `@devmoods/typed-config: access before init (tried "${prop}")`,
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

export function readEnv(key: string): string | undefined;
export function readEnv(key: string, defaultValue: string): string;
export function readEnv(
  key: string,
  defaultValue?: string,
): string | undefined {
  const value = process.env[key];
  return value ?? defaultValue;
}

readEnv.number = readEnvNumber;
readEnv.boolean = readEnvBoolean;

function readEnvNumber(key: string, defaultValue: number): number {
  const str = readEnv(key, `${defaultValue}`);
  return parseFloat(str);
}

function readEnvBoolean(key: string, defaultValue: boolean): boolean {
  return ['true', '1', 't'].includes(
    readEnv(key, `${defaultValue}`).toLowerCase(),
  );
}
