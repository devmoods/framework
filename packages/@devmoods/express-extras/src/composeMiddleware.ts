export type Next<T = void> = (err?: Error | null) => T;
export type RequestHandler<T, U, V = void> = (
  req: T,
  res: U,
  next: Next<V>,
) => V;
export type ErrorHandler<T, U, V = void> = (
  err: Error,
  req: T,
  res: U,
  next: Next<V>,
) => V;
export type Middleware<T, U, V = void> =
  | RequestHandler<T, U, V>
  | ErrorHandler<T, U, V>;

export type Handler<T, U, V = void> =
  | Middleware<T, U, V>
  | NestedMiddleware<T, U, V>;

export interface NestedMiddleware<T, U, V = void> extends ReadonlyArray<
  Handler<T, U, V>
> {}

/**
 * Compose an array of middleware handlers into a single handler.
 */
export function compose<T, U, V = void>(
  ...handlers: Handler<T, U, V>[]
): RequestHandler<T, U, V> {
  const middleware = generate(handlers);

  return function requestMiddleware(req: T, res: U, done: Next<V>) {
    return middleware(null, req, res, done);
  };
}

/**
 * Wrap middleware handlers.
 */
export function errors<T, U, V = void>(
  ...handlers: Handler<T, U, V>[]
): ErrorHandler<T, U, V> {
  return generate(handlers);
}

/**
 * Generate a composed middleware function.
 */
function generate<T, U, V = void>(handlers: Array<Handler<T, U, V>>) {
  const stack = (handlers as unknown[]).flat(Infinity) as Middleware<T, U, V>[];

  return function middleware(
    err: Error | null,
    req: T,
    res: U,
    done: Next<V>,
  ): V {
    let index = -1;

    // oxlint-disable-next-line @typescript-eslint/no-shadow
    function dispatch(pos: number, err?: Error | null): V {
      const handler = stack[pos];

      index = pos;

      if (index === stack.length) {
        return done(err);
      }

      // oxlint-disable-next-line @typescript-eslint/no-shadow
      function next(err?: Error | null) {
        /* v8 ignore next -- @preserve */
        if (pos < index) {
          throw new TypeError('`next()` called multiple times');
        }

        return dispatch(pos + 1, err);
      }

      try {
        if (handler.length === 4) {
          /* v8 ignore next -- @preserve */
          if (err) {
            return (handler as ErrorHandler<T, U, V>)(err, req, res, next);
          }
        } else {
          if (!err) {
            return (handler as RequestHandler<T, U, V>)(req, res, next);
          }
        }
      } catch (e: any) {
        /* v8 ignore next -- @preserve */
        if (index > pos) {
          throw e;
        }

        /* v8 ignore next -- @preserve */
        return next(e);
      }

      return next(err);
    }

    return dispatch(0, err);
  };
}
