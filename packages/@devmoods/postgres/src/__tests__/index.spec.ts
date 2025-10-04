import * as mod from '../index.js';

test('exports', () => {
  const exportedNames = Object.keys(mod).sort((a, b) => a.localeCompare(b));

  expect(exportedNames).toEqual([
    'asCli',
    'Connection',
    'createPostgres',
    'DoesNotExistError',
    'escapePostgresIdentifier',
    'escapePostgresLiteral',
    'formatSql',
    'generateDatabaseTypes',
    'IntegrityError',
    'joinStatements',
    'Migrator',
    'MultipleRowsReturnedError',
    'postgresConfig',
    'sql',
    'SqlStatement',
    'Transaction',
    'transactionStorage',
  ]);
});
