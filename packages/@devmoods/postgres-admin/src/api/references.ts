import {
  type createPostgres,
  joinStatements,
  sql,
  type SqlStatement,
} from '@devmoods/express-extras';

import { sourceColumn, sourceTable } from './columns.js';
import { estimatedRows, EXACT_COUNT_LIMIT } from './rowCounts.js';
import { qualifiedTable } from './utils.js';

import {
  type LimitedCount,
  type RowReference,
  type TableDefinition,
} from '../types.js';

type Postgres = ReturnType<typeof createPostgres>;

/** `confdeltype` in `pg_constraint`. */
const deleteRules = {
  a: 'stop',
  r: 'stop',
  c: 'delete',
  n: 'set-null',
  d: 'set-default',
} as const;

interface ForeignKeyRow {
  schema_name: string;
  table_name: string;
  column_name: string;
  referenced_column: string;
  delete_rule: keyof typeof deleteRules;
  estimate: number;
  has_index: boolean;
}

/**
 * The foreign keys of one column that point to the table. Postgres copies a
 * foreign key to each partition, and those copies are left out.
 */
function readForeignKeysTo(postgres: Postgres, table: TableDefinition) {
  return postgres.all<ForeignKeyRow>(sql`
    SELECT n.nspname AS schema_name, c.relname AS table_name,
      a.attname AS column_name, ra.attname AS referenced_column,
      con.confdeltype AS delete_rule,
      ${estimatedRows} AS estimate,
      EXISTS (
        SELECT 1 FROM pg_index i
        WHERE i.indrelid = c.oid AND i.indkey[0] = a.attnum
          AND i.indisvalid AND i.indpred IS NULL
      ) AS has_index
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = con.conkey[1]
    JOIN pg_class rc ON rc.oid = con.confrelid
    JOIN pg_namespace rn ON rn.oid = rc.relnamespace
    JOIN pg_attribute ra ON ra.attrelid = rc.oid AND ra.attnum = con.confkey[1]
    WHERE con.contype = 'f' AND con.conparentid = 0
      AND cardinality(con.conkey) = 1
      AND rn.nspname = ${table.schemaName} AND rc.relname = ${table.tableName}
    ORDER BY n.nspname, c.relname, a.attnum, con.oid
  `);
}

/** Counts the rows of each query, but reads at most the limit + 1 of them. */
export async function countUpToLimit(
  postgres: Postgres,
  queries: { from: SqlStatement; where: SqlStatement }[],
): Promise<LimitedCount[]> {
  if (queries.length === 0) {
    return [];
  }

  // One statement, not one per query.
  const rows = await postgres.all<{ count: string }>(sql`
    ${joinStatements(
      queries.map(
        ({ from, where }, index) => sql`
          SELECT ${index}::int AS index, (
            SELECT COUNT(*) FROM (
              SELECT 1 FROM ${from} ${sourceTable}
              WHERE ${where}
              LIMIT ${EXACT_COUNT_LIMIT + 1}
            ) matches
          ) AS count`,
      ),
      ' UNION ALL ',
    )}
    ORDER BY index
  `);

  return rows.map((row) => ({
    count: Math.min(Number(row.count), EXACT_COUNT_LIMIT),
    isLimited: Number(row.count) > EXACT_COUNT_LIMIT,
  }));
}

/** The columns in other tables that point to the row, with how many rows do. */
export async function readRowReferences(
  postgres: Postgres,
  table: TableDefinition,
  primaryKey: string,
  pk: string,
): Promise<RowReference[]> {
  const foreignKeys = await readForeignKeysTo(postgres, table);

  if (foreignKeys.length === 0) {
    return [];
  }

  // Most point to the primary key, but any unique column can be used.
  const referencedColumns = [
    ...new Set(foreignKeys.map((fk) => fk.referenced_column)),
  ];
  const selectFromRow = (fields: SqlStatement) => sql`
    SELECT ${fields} FROM ${qualifiedTable(table)} ${sourceTable}
    WHERE ${sourceColumn(primaryKey)} = ${pk}`;

  const values = await postgres.get<Record<string, string | null>>(
    selectFromRow(
      joinStatements(
        referencedColumns.map(
          (column) =>
            sql`${sourceColumn(column)}::text AS ${sql.identifier(column)}`,
        ),
        ', ',
      ),
    ),
  );

  const references = foreignKeys.flatMap((fk) => {
    const value = values[fk.referenced_column];
    // Without an index, a count reads the whole table.
    const canCount = fk.has_index || fk.estimate < EXACT_COUNT_LIMIT;

    return value == null ? [] : [{ fk, value, canCount }];
  });

  const counts = await countUpToLimit(
    postgres,
    references
      .filter(({ canCount }) => canCount)
      .map(({ fk }) => ({
        from: qualifiedTable({
          schemaName: fk.schema_name,
          tableName: fk.table_name,
        }),
        // Not the value as text: a bigint key can be too big for an integer
        // column that points to it.
        where: sql`${sourceColumn(fk.column_name)} = (${selectFromRow(sourceColumn(fk.referenced_column))})`,
      })),
  );

  return references.map(({ fk, value, canCount }) => ({
    tableId: `${fk.schema_name}.${fk.table_name}`,
    column: fk.column_name,
    value,
    onDelete: deleteRules[fk.delete_rule],
    rows: canCount ? counts.shift()! : null,
  }));
}
