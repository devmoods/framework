import { DatabaseError } from 'pg';

export class ConcurrentTransactionQueryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConcurrentTransactionQueryError';
  }
}

export class TransactionFinishedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransactionFinishedError';
  }
}

/**
 * Thrown when COMMIT did not commit, because a query in the transaction
 * failed and the error was caught. `cause` is the error from that query.
 */
export class TransactionAbortedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransactionAbortedError';
  }
}

/**
 * Thrown by `postgres.transaction()` when `onCommit()` hooks failed. The
 * transaction was committed, so the data is saved. `errors` has the errors
 * of the hooks.
 */
export class CommitHookError extends AggregateError {
  constructor(errors: unknown[]) {
    super(
      errors,
      `${errors.length} onCommit() hook(s) failed after the transaction was committed.`,
    );
    this.name = 'CommitHookError';
  }
}

export class TransactionCleanupError extends Error {
  originalError: unknown;
  cleanupError: unknown;

  constructor(
    message: string,
    options: ErrorOptions & {
      originalError: unknown;
      cleanupError: unknown;
    },
  ) {
    super(message, options);
    this.name = 'TransactionCleanupError';
    this.originalError = options.originalError;
    this.cleanupError = options.cleanupError;
  }
}

export class DoesNotExistError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DoesNotExistError';
  }
}

export class MultipleRowsReturnedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MultipleRowsReturnedError';
  }
}

export interface PostgresErrorOptions extends ErrorOptions {
  code?: string;
  detail?: string;
  constraint?: string;
  table?: string;
  column?: string;
  schema?: string;
  hint?: string;
}

export class PostgresError extends Error {
  code?: string;
  detail?: string;
  constraint?: string;
  table?: string;
  column?: string;
  schema?: string;
  hint?: string;

  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'PostgresError';
    this.code = options?.code;
    this.detail = options?.detail;
    this.constraint = options?.constraint;
    this.table = options?.table;
    this.column = options?.column;
    this.schema = options?.schema;
    this.hint = options?.hint;
  }
}

export class IntegrityError extends PostgresError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'IntegrityError';
  }
}

export class UniqueViolationError extends IntegrityError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'UniqueViolationError';
  }
}

export class ForeignKeyViolationError extends IntegrityError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'ForeignKeyViolationError';
  }
}

export class NotNullViolationError extends IntegrityError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'NotNullViolationError';
  }
}

export class CheckViolationError extends IntegrityError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'CheckViolationError';
  }
}

export class SerializationFailureError extends PostgresError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'SerializationFailureError';
  }
}

export class DeadlockDetectedError extends PostgresError {
  constructor(message: string, options?: PostgresErrorOptions) {
    super(message, options);
    this.name = 'DeadlockDetectedError';
  }
}

interface PostgresDriverError extends Error {
  code: string;
  detail?: string;
  constraint?: string;
  table?: string;
  column?: string;
  schema?: string;
  hint?: string;
}

// PostgreSQL SQLSTATE codes are always 5 ASCII uppercase letters/digits.
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

function isPostgresDriverError(error: unknown): error is PostgresDriverError {
  if (!(error instanceof Error)) {
    return false;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') {
    return false;
  }

  if (error instanceof DatabaseError) {
    return true;
  }

  // Exclude Node.js system/network errors (ECONNREFUSED, EPIPE, EPERM, etc.).
  return (
    SQLSTATE_PATTERN.test(code) && !('errno' in error) && !('syscall' in error)
  );
}

export function mapPostgresError(error: unknown): unknown {
  if (error instanceof PostgresError) {
    return error;
  }

  if (!isPostgresDriverError(error)) {
    return error;
  }

  const message = error.detail
    ? `${error.message}: ${error.detail}`
    : error.message;
  const options: PostgresErrorOptions = {
    cause: error,
    code: error.code,
    detail: error.detail,
    constraint: error.constraint,
    table: error.table,
    column: error.column,
    schema: error.schema,
    hint: error.hint,
  };

  switch (error.code) {
    case '23505':
      return new UniqueViolationError(message, options);
    case '23503':
      return new ForeignKeyViolationError(message, options);
    case '23502':
      return new NotNullViolationError(message, options);
    case '23514':
      return new CheckViolationError(message, options);
    case '40001':
      return new SerializationFailureError(message, options);
    case '40P01':
      return new DeadlockDetectedError(message, options);
    default:
      // Class 23 is Integrity Constraint Violation (e.g. 23P01 exclusion, 23001 restrict).
      if (error.code.startsWith('23')) {
        return new IntegrityError(message, options);
      }
      return new PostgresError(message, options);
  }
}
