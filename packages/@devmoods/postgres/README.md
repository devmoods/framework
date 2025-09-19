# @devmoods/postgres

PostgreSQL utilities for Node.js applications.

## Features

- **Connection Pool Management**: Efficient PostgreSQL connection pooling with automatic cleanup
- **Transaction Support**: Full transaction support with nested transactions using savepoints
- **SQL Query Builder**: Type-safe SQL query building with template literals
- **Database Migrations**: Complete migration system with up/down support
- **TypeScript Generation**: Generate TypeScript types from database schema
- **Error Handling**: Custom error types for common PostgreSQL scenarios

## Installation

```bash
npm install @devmoods/postgres
```

## Quick Start

```typescript
import { createPostgres, sql } from '@devmoods/postgres';

// Create a PostgreSQL instance
const postgres = createPostgres({
  url: 'postgresql://localhost:5432/mydb'
});

// Simple query
const users = await postgres.all(sql`SELECT * FROM users`);

// Transaction
await postgres.transaction(async () => {
  await postgres.insert(sql`INSERT INTO users (name) VALUES ('John')`);
  await postgres.insert(sql`INSERT INTO users (name) VALUES ('Jane')`);
});

// Clean up
await postgres.end();
```

## Configuration

The package uses environment variables for configuration:

- `POSTGRES_URL`: PostgreSQL connection string (required)
- `LOG_SQL`: Enable SQL query logging (default: false)

## API Reference

### createPostgres(options?)

Creates a PostgreSQL instance with connection pooling.

**Options:**
- `url`: Connection string (defaults to `POSTGRES_URL` env var)
- `onError`: Error handler callback
- `onLogStatement`: SQL logging callback
- Other `pg.PoolConfig` options

**Returns:** PostgreSQL instance with methods:
- `query()`, `insert()`, `first()`, `all()`, `get()`
- `transaction()`, `withConnection()`
- `getCurrentTransaction()`, `getCurrentPool()`
- `newPool()`, `clear()`, `end()`

### SQL Query Builder

```typescript
import { sql } from '@devmoods/postgres';

// Basic queries
sql`SELECT * FROM users WHERE id = ${userId}`

// Identifiers
sql`SELECT * FROM ${sql.identifier('user_table')}`

// Raw values
sql`SELECT * FROM users WHERE created_at > ${sql.raw('NOW() - INTERVAL \'1 day\'')}`

// Literal values
sql`SELECT * FROM users WHERE name = ${sql.literal('John')}`

// Spread operations
sql`UPDATE users SET ${sql.spreadUpdate({ name: 'John', age: 30 })} WHERE id = ${userId}`
sql`INSERT INTO users ${sql.spreadInsert({ name: 'John', age: 30 })}`
```

### Migrations

```typescript
import { Migrator } from '@devmoods/postgres';

const migrator = new Migrator({
  pathToMigrations: './db/migrations',
  migrationTableName: 'migrations'
});

// Initialize migrations table
await migrator.init();

// Run migrations
await migrator.runMigrations('up');
await migrator.runMigrations('down');

// Create new migration
await migrator.create('add_users_table', 'sql');
```

### TypeScript Generation

```typescript
import { generateDatabaseTypes } from '@devmoods/postgres';

await generateDatabaseTypes({
  outputPath: './src/types/db.gen.ts',
  connectionString: 'postgresql://localhost:5432/mydb',
  schema: 'public',
  excludeTables: ['migrations']
});
```

## Error Types

- `DoesNotExistError`: Thrown when `get()` finds no rows
- `MultipleRowsReturnedError`: Thrown when `get()` finds multiple rows
- `IntegrityError`: Thrown on constraint violations (e.g., duplicate keys)

## License

ISC