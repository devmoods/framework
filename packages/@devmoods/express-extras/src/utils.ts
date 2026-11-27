import { withTimeout, TimeoutError, delay } from '@devmoods/fetch';

export { withTimeout, TimeoutError, delay };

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
  const str = readEnv(key);
  if (str == null || str.trim() === '') {
    return defaultValue;
  }
  const value = Number(str);
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for env ${key}, got "${str}"`);
  }
  return value;
}

function readEnvBoolean(key: string, defaultValue: boolean): boolean {
  return ['true', '1', 't'].includes(
    readEnv(key, `${defaultValue}`).toLowerCase(),
  );
}
