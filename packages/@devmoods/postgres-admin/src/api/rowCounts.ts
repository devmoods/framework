import {
  type createPostgres,
  joinStatements,
  sql,
} from '@devmoods/express-extras';

import { qualifiedTable } from './utils.js';

import { type TableDefinition } from '../types.js';

/**
 * Tables the planner thinks have fewer rows than this are counted. Bigger
 * tables get the planner's estimate, as COUNT(*) reads the whole table.
 */
export const EXACT_COUNT_LIMIT = 10_000;

/**
 * The planner's estimate for the table `c` in `pg_class`. reltuples is -1 for
 * a table that was never vacuumed or analyzed. Autovacuum does not analyze a
 * partitioned table, so it gets the sum of its partitions.
 */
export const estimatedRows = sql`
  CASE WHEN c.relkind = 'p' THEN (
    SELECT COALESCE(SUM(GREATEST(p.reltuples, 0)), -1)
    FROM pg_partition_tree(c.oid) t
    JOIN pg_class p ON p.oid = t.relid
    WHERE t.isleaf
  ) ELSE c.reltuples END::float8`;

export async function countRows(
  postgres: ReturnType<typeof createPostgres>,
  tables: TableDefinition[],
) {
  // A table with no estimate is counted.
  const estimates = await postgres.all<{
    schema_name: string;
    table_name: string;
    estimate: number;
  }>(sql`
    SELECT n.nspname AS schema_name, c.relname AS table_name,
      ${estimatedRows} AS estimate
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
  `);
  const estimateByTable = new Map(
    estimates.map((row) => [
      `${row.schema_name}\0${row.table_name}`,
      row.estimate,
    ]),
  );

  const rowCounts = new Map<TableDefinition, number>();
  const estimated = new Set<TableDefinition>();
  const toCount: TableDefinition[] = [];

  for (const table of tables) {
    const estimate =
      estimateByTable.get(`${table.schemaName}\0${table.tableName}`) ?? -1;
    if (estimate >= EXACT_COUNT_LIMIT) {
      rowCounts.set(table, Math.round(estimate));
      estimated.add(table);
    } else {
      toCount.push(table);
    }
  }

  if (toCount.length > 0) {
    // One statement, not one per table.
    const counts = await postgres.all<{ index: number; count: string }>(
      joinStatements(
        toCount.map(
          (table, index) =>
            sql`SELECT ${index}::int AS index, COUNT(*) AS count FROM ${qualifiedTable(table)}`,
        ),
        ' UNION ALL ',
      ),
    );

    for (const { index, count } of counts) {
      rowCounts.set(toCount[index], Number(count));
    }
  }

  return { rowCounts, estimated };
}
