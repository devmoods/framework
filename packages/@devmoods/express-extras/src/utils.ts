import { type EventEmitter } from 'node:events';

import { withTimeout, TimeoutError, delay } from '@devmoods/fetch';

export { withTimeout, TimeoutError, delay };

/**
 * Start a high resolution timer
 */
export function startTimer() {
  let start = process.hrtime();
  return {
    /**
     * Reset the timer
     */
    reset() {
      start = process.hrtime();
    },
    /**
     * Get duration in seconds
     */
    getDuration() {
      const elapsed = process.hrtime(start);
      return (elapsed[0] * 1e9 + elapsed[1]) / 1e9;
    },
  };
}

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

export const envPort = (defaultPort = 3000) =>
  readEnv.number('PORT', defaultPort);

export async function waitForEvent(emitter: EventEmitter, event: string) {
  return new Promise((resolve) => {
    emitter.once(event, (...args: any[]) => {
      resolve([args]);
    });
  });
}
