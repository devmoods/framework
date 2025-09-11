import 'vitest';

interface CustomMatchers<R = unknown> {
  toMatchResponse: (statusCode: number, body: unknown) => R;
}

declare module 'vitest' {
  interface Matchers<T = any> extends CustomMatchers<T> {}
}
