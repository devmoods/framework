import { type ExpectStatic } from 'vitest';
import failOnConsole from 'vitest-fail-on-console';

interface CustomMatchers<R = unknown> {
  toMatchResponse: (statusCode: number, body?: unknown) => R;
}

declare module 'vitest' {
  interface Matchers<T = any> extends CustomMatchers<T> {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface Assertion<T = any> extends CustomMatchers<Promise<void>> {}
  interface AsymmetricMatchersContaining extends CustomMatchers {}
}

export { failOnConsole };

/* c8 ignore start */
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

      const body = await getBody();

      // Check status code
      const statusMatches = status === expectedStatusCode;

      // Check body (if provided)
      let bodyMatches = true;
      let bodyMessage = '';

      if (expectedBody !== undefined) {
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
/* c8 ignore stop */
