import { STATUS_CODES } from 'node:http';

import { DoesNotExistError, IntegrityError } from '@devmoods/postgres';
import * as Sentry from '@sentry/node';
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

export function mapToProblem(error: Error): APIProblem {
  if (error instanceof ApiError) {
    const status = error.status || 500;
    const statusMessage = STATUS_CODES[status]!;
    return {
      type: `/api/problems/${statusMessage
        .toLocaleLowerCase()
        .replace(/ /g, '-')}`,
      title: statusMessage,
      detail: error.message || '',
      status,
      ...error.payload,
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

function convertToAPIError(error: Error) {
  if (error instanceof IntegrityError) {
    return Conflict(error.message, { cause: error });
  }
  if (error instanceof DoesNotExistError) {
    return NotFound(error.message, { cause: error });
  }
  if (error instanceof InvalidToken) {
    return Unauthorized(error.message, { cause: error });
  }
  return error;
}

function _errorHandler({ onError }: ErrorHandlerOptions) {
  return (
    err: Error | ApiError,
    req: Request,
    res: Response,
    next: NextFunction, // eslint-disable-line @typescript-eslint/no-unused-vars
  ) => {
    onError?.(err);

    const apiError = convertToAPIError(err);
    const problem = mapToProblem(apiError);
    res.status(problem.status).json(problem);
  };
}

/**
 * Generic error handler for JSON-based apps.
 *
 * Composed together with the Sentry error handler.
 */
export function errorHandler({ onError }: ErrorHandlerOptions = {}) {
  const logger = getLogger();

  const _defaultErrorHandler = (error: Error) => {
    if (error instanceof ApiError && error.status! < 500) {
      logger.warn(`${error.status}: ${error.message}`, {
        reason: error.payload,
      });
    } else {
      logger.error(error);
    }
  };

  return errors([
    Sentry.expressErrorHandler({
      shouldHandleError(error) {
        if (error instanceof ApiError && error.status! < 500) {
          return false;
        }
        return process.env.NODE_ENV === 'production';
      },
    }),
    _errorHandler({
      onError: onError || _defaultErrorHandler,
    }),
  ] as ErrorHandler<any, any>[]);
}
