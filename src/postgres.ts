import pg, {
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';
import { format } from 'sql-formatter';

import { config } from './config.js';
import { startTimer } from './utils.js';

export const escapePostgresIdentifier = pg.escapeIdentifier;
export const escapePostgresLiteral = pg.escapeLiteral;

/**
 * Returns a pretty-printed SQL statement.
 */
export const formatSql = (statement: SqlStatement | string) => {
  const value = statement instanceof SqlStatement ? statement.text : statement;
  return format(value, {
    language: 'postgresql',
    keywordCase: 'upper',
    tabWidth: 2,
    useTabs: false,
  });
};

export interface PostgresOptions extends PoolConfig, ConnectionOptions {
  onError?: (error: Error, client: any) => void;
  url?: PoolConfig['connectionString'];
}

export class DoesNotExistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DoesNotExistError';
  }
}

export class MultipleRowsReturnedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultipleRowsReturnedError';
  }
}

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

type Value = null | string | number | Date;

export interface ConnectionOptions {
  onLogStatement?: (
    statement: SqlStatement | string,
    values: unknown[] | undefined,
    duration: number,
  ) => void;
}

export class Connection {
  client: PoolClient;
  constructor(
    client: PoolClient,
    private options: ConnectionOptions,
  ) {
    this.client = client;
  }

  private onLogStatement(
    text: string | SqlStatement,
    values: unknown[] | undefined,
    duration: number,
  ) {
    if (this.options.onLogStatement) {
      return this.options.onLogStatement(text, values, duration);
    }

    if (config.value.LOG_SQL) {
      console.log(
        `\n${formatSql(text)}\n\nValues: ${JSON.stringify(values)}\nDuration: ${duration}ms\n`,
      );
    }
  }

  async query<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    const timer = startTimer();
    try {
      return await this.client.query(text, values);
    } catch (error: any) {
      if (error.code && error.code === '23505') {
        throw new IntegrityError(`${error.message}: ${error.detail}`);
      }
      throw error;
    } finally {
      this.onLogStatement?.(text, values, timer.getDuration());
    }
  }

  async all<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T[]> {
    const result = await this.query<T>(text, values);
    if (result.rows) {
      return result.rows;
      /* c8 ignore next 2*/
    }
    return [];
  }

  async insert<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    return await this.query(text, values);
  }

  async first<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T | null> {
    const result = await this.query<T>(text, values);
    return result.rows && result.rows.length ? result.rows[0] : null;
  }

  async get<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T> {
    const result = await this.query<T>(text, values);
    if (result.rowCount === 0) {
      throw new DoesNotExistError('Row matching query not found');
    }

    if (result.rowCount! > 1) {
      throw new MultipleRowsReturnedError(
        `Call to postgres.get() returned ${result.rowCount} rows. Expected 1.`,
      );
    }

    return result.rows[0];
  }
}

export class Transaction extends Connection {}

/**
 * Create a new Postgres connection pool with
 * conveience methods for executing queries using
 * one of the available connections.
 *
 * @param config
 */
export function createPostgres({
  onError,
  url = config.value.POSTGRES_URL,
  ...postgresOptions
}: PostgresOptions = {}) {
  const pool = new pg.Pool({ connectionString: url, ...postgresOptions });

  pool.on('error', (e, client) => {
    onError?.(e, client);
  });

  async function withConnection<T>(
    callback: (connection: Connection) => Promise<T>,
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(
        new Connection(client, {
          onLogStatement: postgresOptions.onLogStatement,
        }),
      );
      return result;
    } finally {
      client.release();
    }
  }

  /**
   * Wipe the database schema
   */
  async function clear(force = false) {
    if (!force) {
      return;
    }

    return withConnection(async (connection) => {
      await connection.query('DROP SCHEMA public CASCADE');
      await connection.query(`CREATE SCHEMA public`);
    });
  }

  /**
   * Run queries inside a BEGIN, COMMIT / ROLLBACK transaction.
   */
  async function transaction<T>(
    callback: (connection: Transaction) => Promise<T> | T,
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(
        new Transaction(client, {
          onLogStatement: postgresOptions.onLogStatement,
        }),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
      /* c8 ignore next 3 */
    } finally {
      client.release();
    }
  }

  const query: Connection['query'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.query(...args);
    });
  };

  const insert: Connection['insert'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.insert(...args);
    });
  };

  const first: Connection['first'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.first(...args);
    });
  };

  const all: Connection['all'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.all(...args);
    });
  };

  const get: Connection['get'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.get(...args);
    });
  };

  return {
    insert,
    query,
    first,
    all,
    get,
    withConnection,
    transaction,
    instance: pool,
    clear,
    end() {
      return pool.end();
    },
  };
}

const isRaw = (value: unknown): value is { raw: true; name: string } => {
  return (
    typeof value === 'object' && value !== null && 'raw' in value && !!value.raw
  );
};

export class SqlStatement {
  public stringsAndValues: [string, unknown | undefined][];

  constructor(strings: string[], values: unknown[]) {
    this.stringsAndValues = [];
    this._extract(strings, values);
  }

  _extract(strings: string[], values: unknown[]) {
    for (let i = 0; i < strings.length; i++) {
      const string = strings[i]!;
      const value = values[i];

      if (isRaw(value)) {
        this.stringsAndValues.push([string + value.name, undefined]);
      } else if (value instanceof SqlStatement) {
        this.stringsAndValues.push([string, undefined]);
        this.stringsAndValues.push(...value.stringsAndValues);
      } else {
        this.stringsAndValues.push([string, value]);
      }
    }
  }

  append(statement: SqlStatement | string) {
    if (statement instanceof SqlStatement) {
      this.stringsAndValues.push(...statement.stringsAndValues);
    } else {
      this.stringsAndValues.push([statement, undefined]);
    }
    return this;
  }

  get values() {
    return this.stringsAndValues
      .map(([, value]) => value)
      .filter((x) => x !== undefined);
  }

  get text() {
    let i = 1;
    let result = '';
    for (const [string, value] of this.stringsAndValues) {
      if (value == null) {
        result += string;
      } else {
        result += `${string}$${i}`;
        i += 1;
      }
    }
    return result;
  }
}

export const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
  return new SqlStatement(Array.from(strings), values);
};

function spreadUpdate(data: Record<string, any>): SqlStatement {
  const entries = Object.entries(data);
  if (entries.length === 0) {
    return sql``;
  }

  return joinStatements(
    entries
      .filter(([, value]) => typeof value !== 'undefined')
      .map(
        ([key, value]) =>
          sql`${sql.identifier(key)} = ${value == null ? sql.raw('NULL') : value}`,
      ),
    ', ',
  );
}

function spreadInsert<TData extends Record<string, any>>(
  data: TData | TData[],
): SqlStatement {
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length === 0) {
    return sql``;
  }

  const statement = sql`(`;
  statement.append(
    Object.keys(rows[0])
      .map((k) => escapePostgresIdentifier(k))
      .join(', '),
  );
  statement.append(sql`) VALUES `);

  const toInsert = [];
  for (const row of rows) {
    const values = Object.values(row);
    if (values.length === 0) {
      continue;
    }
    toInsert.push(
      sql`(${joinStatements(
        values.map((value) => sql`${value ?? sql.raw('NULL')}`),
        ', ',
      )})`,
    );
  }

  statement.append(joinStatements(toInsert, ', '));

  return statement;
}

/**
 * Inject an identifier into the template string
 */
sql.identifier = (name: string) => {
  return { name: escapePostgresIdentifier(name), raw: true };
};

/**
 * Inject a raw value into the template string
 */
sql.raw = (name: string) => {
  return { name, raw: true };
};

/**
 * Inject a literal value into the template string
 */
sql.literal = (name: string | null) => {
  if (name === null) {
    return { name: 'NULL', raw: true };
  }
  return { name: escapePostgresLiteral(name), raw: true };
};

sql.spreadUpdate = spreadUpdate;
sql.spreadInsert = spreadInsert;

export function joinStatements(statements: SqlStatement[], separator: string) {
  let i = 0;
  const statement = sql``;
  for (const o of statements) {
    if (i++ !== 0) {
      statement.append(separator);
    }
    statement.append(o);
  }
  return statement;
}
