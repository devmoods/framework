import { createRequire } from 'node:module';

import type * as sqlFormatter from 'sql-formatter';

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

function appendValue(target: StringAndValue[], prefix: string, value: unknown) {
  if (isRaw(value)) {
    target.push([prefix + value.name, undefined]);
  } else if (value instanceof SqlStatement) {
    target.push([prefix, undefined]);
    pushAll(target, value.stringsAndValues);
  } else {
    target.push([prefix, value]);
  }
}

// Reuse the numbered placeholders in bulk inserts. Keep only the first
// 8192, and make each one when a statement first needs it.
const placeholders: string[] = [];

function placeholder(index: number): string {
  if (index < placeholders.length) {
    return placeholders[index]!;
  }

  const text = `$${index + 1}`;
  if (index < 8192) {
    placeholders.push(text);
  }
  return text;
}

export class SqlStatement {
  stringsAndValues: StringAndValue[];
  #valuesCache: unknown[] | null = null;
  #textCache: string | null = null;

  constructor(strings: readonly string[], values: unknown[]) {
    this.stringsAndValues = [];
    this._extract(strings, values);
  }

  _extract(strings: readonly string[], values: unknown[]) {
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

      appendValue(this.stringsAndValues, string, value);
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
      const pairs = this.stringsAndValues;
      const values: unknown[] = [];

      for (let i = 0; i < pairs.length; i++) {
        const value = pairs[i]![1];
        if (value !== undefined) {
          values.push(value);
        }
      }
      this.#valuesCache = values;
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
    const pairs = this.stringsAndValues;
    const length = pairs.length;
    let result = '';
    let paramIndex = 0;

    for (let i = 0; i < length; i++) {
      const pair = pairs[i]!;
      // An invalid escape gives a template part of undefined. The old
      // join('') treated it as empty only for statements over ten parts.
      const prefix = length > 10 ? (pair[0] ?? '') : pair[0];
      if (pair[1] === undefined) {
        result += prefix;
      } else {
        result += prefix + placeholder(paramIndex);
        paramIndex++;
      }
    }
    return result;
  }
}

/**
 * Use this as a tagged template literal to create a SQL statement
 * with safe interpolation of values.
 */
export const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
  return new SqlStatement(strings, values);
};

/**
 * `SET` for an update. A key with `undefined` is left out, `null` sets `NULL`.
 * Give the type of the table to check the keys: `spreadUpdate<NewDB['users']>()`.
 */
function spreadUpdate<TData extends Record<string, any> = Record<string, any>>(
  // `& object`: a string would fit `Partial<Record<string, any>>`.
  data: Partial<TData> & object,
): SqlStatement {
  const statement = new SqlStatement([], []);
  const pairs = statement.stringsAndValues;
  let count = 0;

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) {
      continue;
    }

    const prefix = `${count > 0 ? ', ' : ''}${escapePostgresIdentifier(key)} = `;
    if (value === null) {
      pairs.push([`${prefix}NULL`, undefined]);
    } else {
      appendValue(pairs, prefix, value);
    }
    count++;
  }

  if (count === 0) {
    throw new Error('Invalid SQL, no values to update');
  }

  return statement;
}

/**
 * Columns and `VALUES` for an insert. The columns are the keys of all the
 * rows, in the order they first show up. A row that leaves a key out, or sets
 * it to `undefined`, inserts `DEFAULT` there. Give `null` to insert `NULL`.
 * Give the type of the table to check the keys:
 * `spreadInsert<NewDB['users']>()`.
 */
function spreadInsert<TData extends Record<string, any>>(
  data: TData | TData[],
): SqlStatement {
  const rows = Array.isArray(data) ? data : [data];

  const columnSet = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;

    for (const key in row) {
      if (Object.hasOwn(row, key)) {
        columnSet.add(key);
      }
    }
  }
  const columns = [...columnSet];
  if (columns.length === 0) {
    throw new Error('Invalid SQL, no values to insert');
  }

  const statement = new SqlStatement([], []);
  const pairs = statement.stringsAndValues;
  const header = `(${columns.map((k) => escapePostgresIdentifier(k)).join(', ')}) VALUES `;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    let prefix = r === 0 ? `${header}(` : '), (';

    for (let c = 0; c < columns.length; c++) {
      const key = columns[c]!;
      const value = Object.hasOwn(row, key) ? row[key] : undefined;

      if (value === undefined) {
        prefix += 'DEFAULT';
      } else if (value === null) {
        prefix += 'NULL';
      } else if (isRaw(value)) {
        prefix += value.name;
      } else if (value instanceof SqlStatement) {
        pairs.push([prefix, undefined]);
        pushAll(pairs, value.stringsAndValues);
        prefix = '';
      } else {
        pairs.push([prefix, value]);
        prefix = '';
      }

      if (c < columns.length - 1) {
        prefix += ', ';
      }
    }

    if (prefix) {
      pairs.push([prefix, undefined]);
    }
  }

  pairs.push([')', undefined]);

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
  const statement = new SqlStatement([], []);
  const pairs = statement.stringsAndValues;

  for (let i = 0; i < statements.length; i++) {
    if (i > 0) {
      pairs.push([separator, undefined]);
    }
    pushAll(pairs, statements[i]!.stringsAndValues);
  }

  return statement;
}

// formatSql() is synchronous. Load the formatter and its dialects on first use.
let formatter: typeof sqlFormatter;

// Query logs often repeat the same SQL with different parameter values.
// Keep only the text. Formatting can add whitespace, so limit both lengths.
const recentFormats = new Map<string, string>();
const MAX_CACHED_LENGTH = 4096;

/**
 * Returns a pretty-printed SQL statement.
 *
 * The statement is returned as it is when the formatter can not parse it.
 * It is used for logging, where a strange query must never be an error.
 */
export const formatSql = (statement: SqlStatement | string) => {
  const value = statement instanceof SqlStatement ? statement.text : statement;
  const cached = recentFormats.get(value);
  if (cached !== undefined) {
    return cached;
  }

  formatter ??= createRequire(import.meta.url)('sql-formatter');
  let formatted: string;
  try {
    formatted = formatter.format(value, {
      language: 'postgresql',
      keywordCase: 'upper',
      tabWidth: 2,
      useTabs: false,
    });
  } catch {
    return value;
  }

  if (
    value.length <= MAX_CACHED_LENGTH &&
    formatted.length <= MAX_CACHED_LENGTH
  ) {
    if (recentFormats.size === 32) {
      recentFormats.delete(recentFormats.keys().next().value!);
    }
    recentFormats.set(value, formatted);
  }
  return formatted;
};
