import { ApiError, getLogger, logError } from '@devmoods/express-extras';
import { DoesNotExistError, IntegrityError } from '@devmoods/postgres';
import { FateRequestError } from '@nkzw/fate/server';

const logger = getLogger();

type FateCode = ConstructorParameters<typeof FateRequestError>[0];

const codes: Record<number, FateCode> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
};

/**
 * fate sends every error that is not a `FateRequestError` as "Internal server
 * error.", and does not log it. `errorHandler()` from express-extras never
 * sees it either, since fate answers the request.
 *
 * So the resolvers go through this: the errors of express-extras and
 * @devmoods/postgres get the code they would have had in a route, and the
 * others are logged before fate hides them.
 */
export async function guard<T>(resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch (error) {
    throw toFateError(error);
  }
}

export function toFateError(error: unknown): unknown {
  if (error instanceof FateRequestError) {
    return error;
  }
  if (error instanceof DoesNotExistError) {
    return new FateRequestError('NOT_FOUND', error.message);
  }
  if (error instanceof IntegrityError) {
    // The text of PostgreSQL names tables and constraints. Log it (without
    // the values from the row), and tell the user what to do.
    logError(error);
    // fate has no code for 409
    return new FateRequestError(
      'BAD_REQUEST',
      'Somebody changed this at the same time. Load the page again.',
      { status: 409 },
    );
  }
  if (error instanceof ApiError && error.status && error.status < 500) {
    logger.warn(`${error.status}: ${error.message}`, {
      reason: error.payload,
    });
    return new FateRequestError(
      codes[error.status] ?? 'BAD_REQUEST',
      error.message,
      { status: error.status },
    );
  }
  logger.error(
    error instanceof Error ? error : new Error(String(error)),
    'fate resolver failed',
  );
  return error;
}
