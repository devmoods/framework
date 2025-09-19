// To be augmented by apps and libs
export interface Config {}

type Resolved<T> = { readonly [K in keyof T]: T[K] };

let _loaded = false;
const _config: any = null;

export function loadConfig() {
  _loaded = true;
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
    getOwnPropertyDescriptor() {
      return { configurable: false, enumerable: true };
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
