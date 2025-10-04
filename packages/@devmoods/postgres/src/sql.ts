import { format } from 'sql-formatter';

import { escapePostgresIdentifier, escapePostgresLiteral } from './postgres.js';

const isRaw = (value: unknown): value is { raw: true; name: string } => {
  return (
    typeof value === 'object' && value !== null && 'raw' in value && !!value.raw
  );
};

export class SqlStatement {
  stringsAndValues: [string, unknown | undefined][];
  #valuesCache: unknown[] | null = null;
  #textCache: string | null = null;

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
        // Use spread operator - it's actually faster for small arrays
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
    // Invalidate caches when structure changes
    this.#valuesCache = null;
    this.#textCache = null;
    return this;
  }

  get values() {
    // Cache the values array to avoid recomputation - this is the biggest performance win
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
        if (value == null) {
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
        if (value == null) {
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

function spreadUpdate(data: Record<string, any>): SqlStatement {
  const entries = Object.entries(data);
  if (entries.length === 0) {
    throw new Error('Invalid SQL, no values to update');
  }

  const validEntries = entries.filter(
    ([, value]) => typeof value !== 'undefined',
  );
  if (validEntries.length === 0) {
    throw new Error('Invalid SQL, no values to update');
  }

  return joinStatements(
    validEntries.map(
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

  if (toInsert.length === 0) {
    throw new Error('Invalid SQL, no values to insert');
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
  if (statements.length === 0) {
    return sql``;
  }

  if (statements.length === 1) {
    return statements[0];
  }

  const statement = sql``;
  statement.append(statements[0]);

  for (let i = 1; i < statements.length; i++) {
    statement.append(separator);
    statement.append(statements[i]);
  }

  return statement;
}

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
