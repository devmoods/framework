import { format } from 'node:util';

import { afterEach, beforeEach, type ExpectStatic } from 'vitest';

interface CustomMatchers {
  // Not Vitest's R: the matcher is always async, so it must be awaited.
  toMatchResponse: (statusCode: number, body?: unknown) => Promise<void>;
}

declare module 'vitest' {
  interface Matchers<
    R extends void | Promise<void> = void | Promise<void>,
    T = unknown,
  > extends CustomMatchers {}

  interface AsymmetricMatchersContaining extends CustomMatchers {}
}

type ConsoleMethod = 'assert' | 'debug' | 'error' | 'info' | 'log' | 'warn';
type ConsoleFunction = (...args: unknown[]) => void;

interface FailOnConsoleOptions {
  shouldFailOnAssert?: boolean;
  shouldFailOnDebug?: boolean;
  shouldFailOnError?: boolean;
  shouldFailOnInfo?: boolean;
  shouldFailOnLog?: boolean;
  shouldFailOnWarn?: boolean;
  allowMessage?: (message: string, method: ConsoleMethod) => boolean;
  silenceMessage?: (message: string, method: ConsoleMethod) => boolean;
  shouldPrintMessage?: boolean;
  afterEachDelay?: number;
}

const defaultFailOnConsoleOptions = {
  shouldFailOnAssert: false,
  shouldFailOnDebug: false,
  shouldFailOnError: true,
  shouldFailOnInfo: false,
  shouldFailOnLog: false,
  shouldFailOnWarn: true,
} satisfies Required<
  Pick<
    FailOnConsoleOptions,
    | 'shouldFailOnAssert'
    | 'shouldFailOnDebug'
    | 'shouldFailOnError'
    | 'shouldFailOnInfo'
    | 'shouldFailOnLog'
    | 'shouldFailOnWarn'
  >
>;

const consoleMethodOptions: Array<
  [ConsoleMethod, keyof typeof defaultFailOnConsoleOptions]
> = [
  ['assert', 'shouldFailOnAssert'],
  ['debug', 'shouldFailOnDebug'],
  ['error', 'shouldFailOnError'],
  ['info', 'shouldFailOnInfo'],
  ['log', 'shouldFailOnLog'],
  ['warn', 'shouldFailOnWarn'],
];

export function failOnConsole(options: FailOnConsoleOptions = {}) {
  const resolvedOptions = { ...defaultFailOnConsoleOptions, ...options };

  for (const [method, optionName] of consoleMethodOptions) {
    if (!resolvedOptions[optionName]) {
      continue;
    }

    const calls: string[] = [];
    const consoleMethods = console as Record<ConsoleMethod, ConsoleFunction>;
    const original = consoleMethods[method];

    beforeEach(() => {
      calls.length = 0;
      consoleMethods[method] = (...args: unknown[]) => {
        /* v8 ignore next 3 -- covered by console.assert itself */
        if (method === 'assert' && args[0]) {
          return;
        }

        /* v8 ignore next -- covered by console.assert itself */
        const messageArgs = method === 'assert' ? args.slice(1) : args;
        /* v8 ignore next -- console.assert with no message */
        const message =
          messageArgs.length > 0 ? format(...messageArgs) : 'Assertion failed';

        /* v8 ignore next 3 -- optional diagnostic passthrough */
        if (resolvedOptions.silenceMessage?.(message, method)) {
          return;
        }

        /* v8 ignore next 4 -- optional diagnostic passthrough */
        if (resolvedOptions.allowMessage?.(message, method)) {
          original(...args);
          return;
        }

        /* v8 ignore next 3 -- optional diagnostic passthrough */
        if (resolvedOptions.shouldPrintMessage) {
          original(...args);
        }

        calls.push(message);
      };
    });

    afterEach(async () => {
      /* v8 ignore next 5 -- optional async console flush delay */
      if (resolvedOptions.afterEachDelay) {
        await new Promise((resolve) =>
          setTimeout(resolve, resolvedOptions.afterEachDelay),
        );
      }

      consoleMethods[method] = original;

      if (calls.length > 0) {
        throw new Error(
          `Expected test not to call console.${method}().\n\n${calls.join('\n\n')}`,
        );
      }
    });
  }
}

/* v8 ignore next -- @preserve */
export function extendMatchers(expect: ExpectStatic) {
  expect.extend({
    async toMatchResponse(received, expectedStatusCode, expectedBody) {
      const { isNot } = this;

      // Check if received is a proper response object
      if (
        !received ||
        typeof received !== 'object' ||
        !('status' in received || 'response' in received)
      ) {
        return {
          pass: false,
          message: () =>
            `Expected response object with status property, but received: ${this.utils.printReceived(received)}`,
        };
      }

      const response = 'response' in received ? received.response : received;
      const status = response.status;

      const getBody = () => {
        if (
          response.headers &&
          response.headers.get('content-type')?.includes('application/json')
        ) {
          if ('jsonData' in response && response.jsonData !== undefined) {
            return response.jsonData;
          }
          return response.clone().json();
        }

        if (
          response.headers &&
          response.headers.get('content-type')?.startsWith('text/')
        ) {
          return response.clone().text();
        }

        return response.body;
      };

      // Check status code
      const statusMatches = status === expectedStatusCode;

      // Check body (if provided)
      let bodyMatches = true;
      let bodyMessage = '';

      if (expectedBody !== undefined) {
        const body = await getBody();
        if (typeof expectedBody === 'object' && expectedBody !== null) {
          // For objects, do a deep equality check
          bodyMatches = this.equals(body, expectedBody);
          if (!bodyMatches) {
            bodyMessage = `\n\nExpected body:\n${this.utils.printExpected(expectedBody)}\nReceived body:\n${this.utils.printReceived(body)}`;
          }
        } else {
          // For primitives, do a simple equality check
          bodyMatches = body === expectedBody;
          if (!bodyMatches) {
            bodyMessage = `\n\nExpected body: ${this.utils.printExpected(expectedBody)}\nReceived body: ${this.utils.printReceived(body)}`;
          }
        }
      }

      const pass = statusMatches && bodyMatches;

      let message = '';
      if (!statusMatches) {
        message += `Expected status: ${this.utils.printExpected(expectedStatusCode)}\nReceived status: ${this.utils.printReceived(status)}`;
      }
      if (!bodyMatches) {
        message += bodyMessage;
      }

      return {
        actual: response,
        pass,
        message: () => {
          if (pass && isNot) {
            return `Expected response not to match status ${expectedStatusCode}${expectedBody !== undefined ? ` with body ${this.utils.printExpected(expectedBody)}` : ''}`;
          }
          if (!pass && !isNot) {
            return `Expected response to match status ${expectedStatusCode}${expectedBody !== undefined ? ` with body ${this.utils.printExpected(expectedBody)}` : ''}\n\n${message}`;
          }
          return message;
        },
      };
    },
  });
}
