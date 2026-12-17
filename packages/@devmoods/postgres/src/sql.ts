import { format } from 'sql-formatter';

import { escapePostgresIdentifier, escapePostgresLiteral } from './postgres.js';

class RawSql {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }
}

const isRaw = (value: unknown): value is RawSql => value instanceof RawSql;

type StringAndValue = [string, unknown | undefined];

/**
 * `target.push(...source)` puts every element on the call stack, and throws
 * a RangeError for the long statements a bulk insert makes.
 */
function pushAll(target: StringAndValue[], source: StringAndValue[]) {
  const length = source.length;
  for (let i = 0; i < length; i++) {
    target.push(source[i]!);
  }
}

export class SqlStatement {
  stringsAndValues: StringAndValue[];
  #valuesCache: unknown[] | null = null;
  #textCache: string | null = null;

  constructor(strings: string[], values: unknown[]) {
    this.stringsAndValues = [];
    this._extract(strings, values);
  }

  _extract(strings: string[], values: unknown[]) {
    for (let i = 0; i < strings.length; i++) {
      const string = strings[i]!;
      if (i >= values.length) {
        this.stringsAndValues.push([string, undefined]);
        continue;
      }

      const value = values[i];
      if (value === undefined) {
        throw new TypeError(
          'Cannot interpolate undefined into a SQL statement. Use null for SQL NULL or sql`` for an empty fragment.',
        );
      }

      if (isRaw(value)) {
        this.stringsAndValues.push([string + value.name, undefined]);
      } else if (value instanceof SqlStatement) {
        this.stringsAndValues.push([string, undefined]);
        pushAll(this.stringsAndValues, value.stringsAndValues);
      } else {
        this.stringsAndValues.push([string, value]);
      }
    }
  }

  append(statement: SqlStatement | string) {
    if (statement instanceof SqlStatement) {
      pushAll(this.stringsAndValues, statement.stringsAndValues);
    } else {
      this.stringsAndValues.push([statement, undefined]);
    }
    // Invalidate caches when structure changes
    this.#valuesCache = null;
    this.#textCache = null;
    return this;
  }

  get values() {
    // Cache the values array to avoid recomputation - this is the biggest performance win
    /* v8 ignore next -- @preserve */
    if (this.#valuesCache === null) {
      this.#valuesCache = this.stringsAndValues
        .map(([, value]) => value)
        .filter((x) => x !== undefined);
    }
    return this.#valuesCache;
  }

  get text() {
    // Cache the text for repeated access
    if (this.#textCache === null) {
      this.#textCache = this._buildText();
    }
    return this.#textCache;
  }

  private _buildText(): string {
    // For small strings, concatenation is actually faster than array.join()
    // Use array.join() only for larger strings
    if (this.stringsAndValues.length <= 10) {
      let result = '';
      let paramIndex = 1;

      for (const [string, value] of this.stringsAndValues) {
        if (value === undefined) {
          result += string;
        } else {
          result += `${string}$${paramIndex}`;
          paramIndex++;
        }
      }
      return result;
    } else {
      // For larger strings, use array.join()
      const parts: string[] = [];
      let paramIndex = 1;

      for (const [string, value] of this.stringsAndValues) {
        if (value === undefined) {
          parts.push(string);
        } else {
          parts.push(string, `$${paramIndex}`);
          paramIndex++;
        }
      }
      return parts.join('');
    }
  }
}

/**
 * Use this as a tagged template literal to create a SQL statement
 * with safe interpolation of values.
 */
export const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
  return new SqlStatement(Array.from(strings), values);
};

/**
 * `SET` for an update. A key with `undefined` is left out, `null` sets `NULL`.
 * Give the type of the table to check the keys: `spreadUpdate<NewDB['users']>()`.
 */
function spreadUpdate<TData extends Record<string, any> = Record<string, any>>(
  // `& object`: a string would fit `Partial<Record<string, any>>`.
  data: Partial<TData> & object,
): SqlStatement {
  const entries = Object.entries(data).filter(
    ([, value]) => typeof value !== 'undefined',
  );

  if (entries.length === 0) {
    throw new Error('Invalid SQL, no values to update');
  }

  return joinStatements(
    entries.map(
      ([key, value]) =>
        sql`${sql.identifier(key)} = ${value == null ? sql.raw('NULL') : value}`,
    ),
    ', ',
  );
}

/**
 * Columns and `VALUES` for an insert. The keys of the first row are the
 * columns. A missing key or `undefined` inserts `NULL`, not the default, so
 * leave a column out of every row to get its default. Give the type of the
 * table to check the keys: `spreadInsert<NewDB['users']>()`.
 */
function spreadInsert<TData extends Record<string, any>>(
  data: TData | TData[],
): SqlStatement {
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length === 0) {
    throw new Error('Invalid SQL, no values to insert');
  }

  const statement = sql`(`;
  const firstRowKeys = Object.keys(rows[0]);
  if (firstRowKeys.length === 0) {
    throw new Error('Invalid SQL, no values to insert');
  }

  statement.append(
    firstRowKeys.map((k) => escapePostgresIdentifier(k)).join(', '),
  );
  statement.append(sql`) VALUES `);

  const firstRowKeySet = new Set(firstRowKeys);
  const toInsert = [];
  for (const row of rows) {
    const rowKeys = Object.keys(row);

    if (rowKeys.length === 0) {
      throw new Error('Invalid SQL, row has no values to insert');
    }

    const unknownKeys = rowKeys.filter((key) => !firstRowKeySet.has(key));
    if (unknownKeys.length > 0) {
      throw new Error(
        `Invalid SQL, row contains keys not present in first row: ${unknownKeys.join(', ')}`,
      );
    }

    const values = firstRowKeys.map((key) =>
      Object.hasOwn(row, key) ? row[key] : undefined,
    );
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
  return new RawSql(escapePostgresIdentifier(name));
};

/**
 * Inject a raw value into the template string
 */
sql.raw = (name: string) => {
  return new RawSql(name);
};

/**
 * Inject a literal value into the template string
 */
sql.literal = (name: string | null) => {
  if (name === null) {
    return new RawSql('NULL');
  }
  return new RawSql(escapePostgresLiteral(name));
};

sql.spreadUpdate = spreadUpdate;
sql.spreadInsert = spreadInsert;

export function joinStatements(statements: SqlStatement[], separator: string) {
  // Always a new statement, so appending to the result never changes an input.
  const statement = sql``;

  for (let i = 0; i < statements.length; i++) {
    if (i > 0) {
      statement.append(separator);
    }
    statement.append(statements[i]);
  }

  return statement;
}

/**
 * Returns a pretty-printed SQL statement.
 *
 * The statement is returned as it is when the formatter can not parse it.
 * It is used for logging, where a strange query must never be an error.
 */
export const formatSql = (statement: SqlStatement | string) => {
  const value = statement instanceof SqlStatement ? statement.text : statement;
  try {
    return format(value, {
      language: 'postgresql',
      keywordCase: 'upper',
      tabWidth: 2,
      useTabs: false,
    });
  } catch {
    return value;
  }
};
