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
  const str = readEnv(key, `${defaultValue}`);
  return parseFloat(str);
}

function readEnvBoolean(key: string, defaultValue: boolean): boolean {
  return ['true', '1', 't'].includes(
    readEnv(key, `${defaultValue}`).toLowerCase(),
  );
}

/**
 * Loads a package that is an optional peer dependency. Throws an error that
 * says what to install when the package is missing.
 */
export async function importOptional<T>(
  name: string,
  load: () => Promise<T>,
  usedFor: string,
): Promise<T> {
  try {
    return await load();
  } catch (error: any) {
    if (
      error?.code === 'ERR_MODULE_NOT_FOUND' &&
      String(error.message).includes(name)
    ) {
      throw new Error(
        `${usedFor} needs the package "${name}", but it is not installed. ` +
          `Add it to your app: pnpm add -D ${name}`,
        { cause: error },
      );
    }
    throw error;
  }
}
