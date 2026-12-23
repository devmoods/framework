import { STATUS_CODES } from 'node:http';

import { DoesNotExistError, IntegrityError } from '@devmoods/postgres';

import { InvalidToken } from './auth/errors.js';
import { errors, type ErrorHandler } from './composeMiddleware.js';
import {
  type NextFunction,
  type Request,
  type Response,
} from './http/types.js';
import { getLogger } from './logger.js';

type AnyPayload = Record<string, unknown>;

export class ApiError extends Error {
  status: number | null | undefined;
  payload: AnyPayload | undefined;
}

export const BadRequest = (reason: any, options?: ErrorOptions) =>
  makeError(400, 'Invalid Params', { reason }, options);

export const Forbidden = (detail: string = '', options?: ErrorOptions) =>
  makeError(403, detail, {}, options);

export const NotFound = (
  detail: string = 'Could not find resource',
  options?: ErrorOptions,
) => makeError(404, detail, {}, options);

export const Unauthorized = (
  detail: string = 'Unauthorized',
  options?: ErrorOptions,
) => makeError(401, detail, {}, options);

export const Conflict = (detail: string = '', options?: ErrorOptions) =>
  makeError(409, detail, {}, options);

/**
 * Create a new ApiError instance
 */
export function makeError(
  status: number,
  detail?: string,
  payload?: AnyPayload,
  options?: ErrorOptions,
) {
  const error = new ApiError(detail || STATUS_CODES[status], options);
  error.status = status;
  error.payload = payload;
  return error;
}

/**
 * Problem Details for HTTP APIs
 *
 * @see https://tools.ietf.org/html/rfc7807
 */
export interface APIProblem {
  type: string;
  title: string;
  detail?: string;
  status: number;
  [key: string]: any;
}

/**
 * The HTTP status used for an ApiError. Anything outside 400-599 is 500.
 */
function getErrorStatus(error: ApiError): number {
  const { status } = error;
  return Number.isInteger(status) && status! >= 400 && status! <= 599
    ? status!
    : 500;
}

export function mapToProblem(error: unknown): APIProblem {
  if (error instanceof ApiError) {
    const status = getErrorStatus(error);
    const statusMessage =
      STATUS_CODES[status] || (status < 500 ? 'Client Error' : 'Server Error');
    // Spread the payload first so it cannot override the reserved fields
    return {
      ...error.payload,
      type: `/api/problems/${statusMessage
        .toLocaleLowerCase()
        .replace(/ /g, '-')}`,
      title: statusMessage,
      detail: error.message || '',
      status,
    };
  }

  return {
    type: 'internal-error',
    title: 'Internal Server Error',
    status: 500,
    detail: '',
  };
}

export interface ErrorHandlerOptions {
  /**
   * Intended for side-effects such as reporting to an external service.
   * Replaces the default, `logError()`, so call it from here to keep the
   * logs.
   */
  onError?: (error: Error) => void;
}

function isClientHttpError(
  error: unknown,
): error is Error & { status: number; expose: true } {
  if (!(error instanceof Error)) {
    return false;
  }
  const candidate = error as Error & { status?: unknown; expose?: unknown };
  return (
    candidate.expose === true &&
    typeof candidate.status === 'number' &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 400 &&
    candidate.status < 500
  );
}

/**
 * The message without the `detail` from Postgres, which `mapPostgresError()`
 * adds at the end. It has values from the database: for a CHECK or NOT NULL
 * constraint it is the whole row, also columns the user must not see.
 */
function getMessageWithoutDetail({ message, detail }: IntegrityError): string {
  const suffix = `: ${detail}`;
  return detail && message.endsWith(suffix)
    ? message.slice(0, -suffix.length)
    : message;
}

function convertToAPIError(error: unknown): unknown {
  if (error instanceof IntegrityError) {
    return Conflict(getMessageWithoutDetail(error), { cause: error });
  }
  if (error instanceof DoesNotExistError) {
    return NotFound(error.message, { cause: error });
  }
  if (error instanceof InvalidToken) {
    return Unauthorized(error.message, { cause: error });
  }
  if (isClientHttpError(error)) {
    return makeError(error.status, error.message, undefined, { cause: error });
  }
  return error;
}

/**
 * Maps any error to the problem `errorHandler()` answers with:
 * `DoesNotExistError` is 404, `IntegrityError` 409 (without the `detail` from
 * Postgres, which has values from the database), `InvalidToken` 401, an
 * `ApiError` or a 4xx error with `expose === true` has its own status, and
 * the rest is 500 with an empty `detail`. Use it to answer errors in other
 * protocols than REST.
 */
export function toProblem(error: unknown): APIProblem {
  return mapToProblem(convertToAPIError(error));
}

/**
 * Logs an error like `errorHandler()` does by default: a 4xx error at `warn`,
 * and the rest at `error`, which also sends it to the logger outputs that
 * capture errors, like Sentry.
 */
export function logError(error: unknown): void {
  const logger = getLogger();
  const apiError = convertToAPIError(error);
  if (apiError instanceof ApiError && getErrorStatus(apiError) < 500) {
    logger.warn(`${apiError.status}: ${apiError.message}`, {
      reason: apiError.payload,
    });
  } else {
    logger.error(
      error instanceof Error
        ? error
        : new Error(String(error), { cause: error }),
    );
  }
}

function _errorHandler(onError: (error: Error) => void) {
  return (
    err: Error | ApiError,
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    onError(err);

    if (res.headersSent) {
      return next(err);
    }

    const problem = toProblem(err);
    res.status(problem.status).json(problem);
  };
}

/**
 * Generic error handler for JSON-based apps. Without `onError`, it logs
 * with `logError()`.
 */
export function errorHandler({ onError = logError }: ErrorHandlerOptions = {}) {
  return errors([_errorHandler(onError)] as ErrorHandler<any, any>[]);
}
