import * as mod from '../index.js';

test('exports', () => {
  const exportedNames = Object.keys(mod).sort((a, b) => a.localeCompare(b));

  expect(exportedNames).toEqual([
    'asCli',
    'CheckViolationError',
    'CommitHookError',
    'ConcurrentTransactionQueryError',
    'Connection',
    'createPostgres',
    'DeadlockDetectedError',
    'DoesNotExistError',
    'escapePostgresIdentifier',
    'escapePostgresLiteral',
    'ForeignKeyViolationError',
    'formatSql',
    'generateDatabaseTypes',
    'IntegrityError',
    'joinStatements',
    'mapPostgresError',
    'Migrator',
    'MultipleRowsReturnedError',
    'NotNullViolationError',
    'postgresConfig',
    'PostgresError',
    'SerializationFailureError',
    'sql',
    'SqlStatement',
    'Transaction',
    'TransactionAbortedError',
    'TransactionCleanupError',
    'TransactionFinishedError',
    'transactionStorage',
    'transactionTraceChannel',
    'UniqueViolationError',
  ]);
});
