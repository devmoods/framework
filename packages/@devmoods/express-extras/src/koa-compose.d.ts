// Our own types for koa-compose. The types of faktory-worker import it, but
// faktory-worker does not install them. @types/koa-compose would pull in
// @types/koa, @types/cookies and @types/express.
declare module 'koa-compose' {
  export type Next = () => Promise<unknown>;
  export type Middleware<T> = (context: T, next: Next) => unknown;
  export type ComposedMiddleware<T> = (
    context: T,
    next?: Next,
  ) => Promise<void>;
}
