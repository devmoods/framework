import { STATUS_CODES } from 'node:http';

import { DoesNotExistError, IntegrityError } from '@devmoods/postgres';
import { type NextFunction, type Request, type Response } from 'express';

import { InvalidToken } from './auth/errors.js';
import { errors, type ErrorHandler } from './composeMiddleware.js';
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

export function mapToProblem(error: Error): APIProblem {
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
   * Intended for side-effects such as reporting
   * to an external service.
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
 * Turn errors from the database, auth and `http-errors` into `ApiError`s.
 * Other errors are returned as they are.
 */
export function convertToAPIError(error: Error) {
  if (error instanceof IntegrityError) {
    return Conflict(error.message, { cause: error });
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

function _errorHandler({ onError }: ErrorHandlerOptions) {
  return (
    err: Error | ApiError,
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    onError?.(err);

    if (res.headersSent) {
      return next(err);
    }

    const apiError = convertToAPIError(err);
    const problem = mapToProblem(apiError);
    res.status(problem.status).json(problem);
  };
}

/**
 * Log an error the way `errorHandler()` does: a warning for 4xx, an error
 * for the rest.
 */
export function logError(error: Error) {
  const apiError = convertToAPIError(error);
  if (apiError instanceof ApiError && getErrorStatus(apiError) < 500) {
    getLogger().warn(`${apiError.status}: ${apiError.message}`, {
      reason: apiError.payload,
    });
  } else {
    getLogger().error(error);
  }
}

/**
 * Generic error handler for JSON-based apps.
 */
export function errorHandler({ onError }: ErrorHandlerOptions = {}) {
  return errors([
    _errorHandler({
      onError: onError || logError,
    }),
  ] as ErrorHandler<any, any>[]);
}
