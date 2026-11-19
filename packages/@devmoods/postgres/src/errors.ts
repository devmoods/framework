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

export class PostgresError extends Error {
  code?: string;
  detail?: string;

  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'PostgresError';
    this.code = options?.code;
    this.detail = options?.detail;
  }
}

export class IntegrityError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'IntegrityError';
  }
}

export class UniqueViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'UniqueViolationError';
  }
}

export class ForeignKeyViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'ForeignKeyViolationError';
  }
}

export class NotNullViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'NotNullViolationError';
  }
}

export class CheckViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'CheckViolationError';
  }
}

export class SerializationFailureError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'SerializationFailureError';
  }
}

export class DeadlockDetectedError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'DeadlockDetectedError';
  }
}

interface PostgresDriverError extends Error {
  code: string;
  detail?: string;
}

function isPostgresDriverError(error: unknown): error is PostgresDriverError {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

export function mapPostgresError(error: unknown): unknown {
  if (!isPostgresDriverError(error)) {
    return error;
  }

  const message = error.detail
    ? `${error.message}: ${error.detail}`
    : error.message;
  const options = {
    cause: error,
    code: error.code,
    detail: error.detail,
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
      return new PostgresError(message, options);
  }
}
