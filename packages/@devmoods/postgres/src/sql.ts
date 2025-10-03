import { format } from 'sql-formatter';

import { escapePostgresIdentifier, escapePostgresLiteral } from './postgres.js';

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
    throw new Error('Invalid SQL, no values to update');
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
    throw new Error('Invalid SQL, no values to insert');
  }

  // Build a stable, unified column list across all rows.
  // Preserve order of first appearance to keep deterministic SQL.
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }

  if (columns.length === 0) {
    throw new Error('Invalid SQL, no values to insert');
  }

  const statement = sql`(`;
  statement.append(columns.map((k) => escapePostgresIdentifier(k)).join(', '));
  statement.append(sql`) VALUES `);

  const toInsert: SqlStatement[] = [];
  for (const row of rows) {
    const valueFragments: SqlStatement[] = columns.map((column) => {
      if (!(column in row) || row[column] === undefined || row[column] === null) {
        return sql`${sql.raw('NULL')}`;
      }
      return sql`${row[column]}`;
    });

    toInsert.push(sql`(${joinStatements(valueFragments, ', ')})`);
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
