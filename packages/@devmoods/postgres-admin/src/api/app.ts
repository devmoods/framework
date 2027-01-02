import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BadRequest,
  type createPostgres,
  generateCsrfToken,
  joinStatements,
  sql,
  type SqlStatement,
  createRouter,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import {
  selectColumns,
  selectValue,
  sourceColumn,
  sourceTable,
} from './columns.js';
import { countUpToLimit, readRowReferences } from './references.js';
import { getRowConditions, withValuesFromUrl } from './rowConditions.js';
import { countRows } from './rowCounts.js';
import { serveClientFiles } from './static.js';
import {
  getDatabaseName,
  getFreshTable,
  getTable,
  readTables,
} from './structure.js';
import {
  counter,
  escapeLike,
  parseOrderBy,
  qualifiedTable,
  queryParamToArray,
} from './utils.js';

import { normalizeBasename } from '../basename.js';
import {
  type GetTablesApiResponse,
  SUGGESTION_LIMIT,
  type TableDefinition,
  type UnknownTableRow,
} from '../types.js';

export interface AdminRouterOptions {
  postgres: ReturnType<typeof createPostgres>;
  basename?: string;
  indexHtml?: string;
  uiOptions?: AdminUIOptions;
}

export interface AdminUIOptions {
  title?: string;
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// The server is bundled into dist/index.js, next to dist/client.
const clientDir = fileURLToPath(new URL('./client/', import.meta.url));

function selectFields(table: TableDefinition, columns: string[]) {
  const fields = columns.map(
    (column) =>
      sql`${selectValue(table.columnMetadata[column], sourceColumn(column))} AS ${sql.identifier(column)}`,
  );

  return joinStatements(fields, ', ');
}

/** Compares a time from the request body with one from `selectValue()`. */
function isSameTime(sent: unknown, current: unknown) {
  return (
    sent === current ||
    ((typeof sent === 'string' || typeof sent === 'number') &&
      typeof current === 'string' &&
      new Date(sent).getTime() === new Date(current).getTime())
  );
}

export function createAdminRouter({
  postgres,
  basename = '/admin',
  indexHtml = path.join(clientDir, '_index.html'),
  uiOptions = {},
}: AdminRouterOptions) {
  const router = createRouter();

  if (!basename.startsWith('/')) {
    throw new Error(`Option 'basename' must start with a slash /`);
  }
  const clientBasename = normalizeBasename(basename);
  // Relative asset URLs must resolve from the mount path, also on a reload
  // of a nested URL like /admin/public.users/edit/1.
  const baseHref = clientBasename ? `/${clientBasename}/` : '/';

  const unknownTableRow = type('Record<string, unknown>');

  router.get('/api/tables', {}, async () => {
    const { databaseName, tables } = await readTables(
      postgres.connectionString,
      postgres,
    );
    const { rowCounts, estimated } = await countRows(postgres, tables);
    // Public tables can also be named without the schema.
    const keys = (table: TableDefinition) =>
      table.schemaName === 'public'
        ? [table.tableId, table.tableName]
        : [table.tableId];
    return {
      databaseName,
      tables,
      rowCounts: Object.fromEntries(
        tables.flatMap((table) =>
          keys(table).map((key) => [key, rowCounts.get(table) ?? 0]),
        ),
      ),
      estimatedRowCounts: tables
        .filter((table) => estimated.has(table))
        .flatMap(keys),
    } satisfies GetTablesApiResponse;
  });

  /**
   * Rows to pick for a foreign key to `:column`, with only that column and
   * `?columns=`. `?search=` finds rows where each word is in one of them or
   * starts the key, and `?value=` the row with that key.
   */
  router.get(
    '/api/tables/:table/suggestions/:column',
    {
      query: type({
        columns: 'string|string[]?',
        search: 'string?',
        value: 'string?',
      }),
    },
    async (req) => {
      const table = req.params.table;
      const definition = await getTable(
        table,
        postgres.connectionString,
        postgres,
      );
      const key = req.params.column;
      const labelColumns = new Set(queryParamToArray(req.query.columns));
      const columns = [...new Set([key, ...labelColumns])];
      const invalidColumns = columns.filter(
        (column) => !definition.columnNames.includes(column),
      );

      if (invalidColumns.length > 0) {
        throw BadRequest(
          `Invalid column ${invalidColumns.join(', ')}. Must be one of: ${definition.columnNames.join(', ')}`,
        );
      }

      const matches = (getPattern: (column: string) => string) =>
        joinStatements(
          columns.map(
            (column) =>
              sql`${sourceColumn(column)}::text ILIKE ${getPattern(column)}`,
          ),
          ' OR ',
        );

      const search = (req.query.search ?? '').trim();
      const words = search ? search.split(/\s+/).map(escapeLike) : [];
      const eachWordMatches = (
        getPattern: (word: string, column: string) => string,
      ) =>
        words.map(
          (word) => sql`(${matches((column) => getPattern(word, column))})`,
        );

      // A short word is in the middle of most UUIDs, so a key that is not in
      // the label only matches from its start.
      const conditions = eachWordMatches((word, column) =>
        labelColumns.has(column) ? `%${word}%` : `${word}%`,
      );

      if (req.query.value !== undefined) {
        conditions.push(sql`${sourceColumn(key)} = ${req.query.value}`);
      }

      const statement = sql`
        SELECT ${selectFields(definition, columns)}
        FROM ${qualifiedTable(definition)} ${sourceTable}
      `;

      if (conditions.length > 0) {
        statement.append(sql` WHERE ${joinStatements(conditions, ' AND ')}`);
      }

      statement.append(' ORDER BY ');

      // Else a row named "Ann" can not be found among many named "Anna".
      if (search) {
        const isExact = joinStatements(
          [
            matches(() => escapeLike(search)),
            joinStatements(
              eachWordMatches((word) => word),
              ' AND ',
            ),
          ],
          ' OR ',
        );
        statement.append(sql`(${isExact}) IS TRUE DESC, `);
      }

      statement.append(sql`${sourceColumn(key)} LIMIT ${SUGGESTION_LIMIT}`);

      return postgres.all<UnknownTableRow>(statement);
    },
  );

  /** The rows in other tables that point to the row. */
  router.get('/api/tables/:table/references/:pk', {}, async (req) => {
    const { table, pk } = req.params;
    const definition = await getTable(
      table,
      postgres.connectionString,
      postgres,
    );

    if (!definition.primaryKey) {
      throw BadRequest(`Table ${table} has no primary key`);
    }

    return readRowReferences(postgres, definition, definition.primaryKey, pk);
  });

  /** How many rows `/api/tables/:table` has for the same query. */
  router.get(
    '/api/counts/:table',
    {
      query: type({ filter: 'string|string[]?', search: 'string?' }),
    },
    async (req) => {
      const definition = await getTable(
        req.params.table,
        postgres.connectionString,
        postgres,
      );
      const conditions = getRowConditions(definition, req.query);
      const [count] = await withValuesFromUrl(() =>
        countUpToLimit(postgres, [
          {
            from: qualifiedTable(definition),
            where: joinStatements([sql`TRUE`, ...conditions], ' AND '),
          },
        ]),
      );

      return count;
    },
  );

  /**
   * Rows of the table. `?filter=` is like `status:is:cancelled` (see
   * `rowFilters.ts`). With more than one, a row must match all of them.
   * `?schema=fresh` uses the columns as they are now, not as they were when
   * the tables were last read.
   */
  router.get(
    '/api/tables/:table',
    {
      query: type({
        order: 'string|string[]?',
        limit: 'string.numeric?',
        page: 'string.numeric?',
        search: 'string?',
        filter: 'string|string[]?',
        schema: "'fresh'?",
      }),
    },
    async (req) => {
      const table = req.params.table;
      const orders = queryParamToArray(req.query.order);
      const limit = parseInt((req.query.limit ?? '50') as string);
      const page = parseInt((req.query.page ?? '1') as string);

      if (limit < 1 || limit > 500) {
        throw BadRequest('Limit must be between 1 and 500');
      }
      if (page < 1) {
        throw BadRequest('Page must be 1 or greater');
      }

      const readTable = req.query.schema === 'fresh' ? getFreshTable : getTable;
      const definition = await readTable(
        table,
        postgres.connectionString,
        postgres,
      );
      const conditions = getRowConditions(definition, req.query);
      const orderBy = orders
        .map((order) => parseOrderBy(order))
        .filter((x) => x != null);

      const allowedColumnNames = definition.columnNames.concat(
        definition.relatedColumnNames,
      );

      if (
        orderBy &&
        !orderBy.every((x) => allowedColumnNames.includes(x.column))
      ) {
        throw BadRequest(
          `Invalid order value ${orderBy.map((x) => x.column).join(', ')}. Must be one of: ${allowedColumnNames.join(', ')}`,
        );
      }

      const fieldsToSelect = [selectColumns(definition)];
      // The columns as they are stored: to_json() gives values with no order.
      const orderColumns = new Map(
        definition.columnNames.map((name) => [name, sourceColumn(name)]),
      );

      const foreignTables = Object.fromEntries(
        await Promise.all(
          definition.columnNames
            .flatMap((column) => {
              const metadata = definition.columnMetadata[column];
              return metadata.foreignKeys.map((x) => x.tableId);
            })
            .map(
              async (t) =>
                [
                  t,
                  await getTable(t, postgres.connectionString, postgres),
                ] as const,
            ),
        ),
      );

      const aliasCounter = counter();

      const joins: SqlStatement[] = [];
      // The join that a column of another table comes from
      const joinsByColumn = new Map<string, SqlStatement>();

      for (const column of definition.columnNames) {
        const metadata = definition.columnMetadata[column];

        for (const {
          tableId: fkTable,
          column: fkColumn,
        } of metadata.foreignKeys) {
          const alias = `${fkTable}_${aliasCounter.get(fkTable)}`;
          const foreignTable = foreignTables[fkTable];
          const prefix = column.replace(/_id$/, '');
          const join = sql`
            LEFT JOIN ${qualifiedTable(foreignTable)} ${sql.identifier(alias)}
            ON ${sql.identifier(alias)}.${sql.identifier(fkColumn)} = ${sourceColumn(column)}`;

          joins.push(join);

          for (const foreignColumn of foreignTable.columnNames) {
            const name = `${prefix}__${foreignColumn}`;
            const value = sql`${sql.identifier(alias)}.${sql.identifier(foreignColumn)}`;

            if (!orderColumns.has(name)) {
              orderColumns.set(name, value);
              joinsByColumn.set(name, join);
            }
            fieldsToSelect.push(
              sql`${selectValue(foreignTable.columnMetadata[foreignColumn], value)} AS ${sql.identifier(name)}`,
            );
          }
        }
      }

      const fields = joinStatements(fieldsToSelect, ', ');
      const from = sql`${qualifiedTable(definition)} ${sourceTable}`;
      const where =
        conditions.length > 0
          ? sql`WHERE ${joinStatements(conditions, ' AND ')}`
          : sql``;
      const pageOfRows = sql`LIMIT ${limit} OFFSET ${limit * (page - 1)}`;

      const sorting = orderBy.map(
        (o) =>
          // oxlint-disable-next-line devmoods/sql-raw-literal -- parseOrderBy() gives 'ASC' or 'DESC'
          sql`${orderColumns.get(o.column)!} ${sql.raw(o.direction)}`,
      );
      const { primaryKey } = definition;

      // Without it, rows with the same value have no fixed order. Then a row
      // can be on two pages, and another on none.
      if (primaryKey && !orderBy.some((o) => o.column === primaryKey)) {
        sorting.push(sourceColumn(primaryKey));
      }

      const order =
        sorting.length > 0
          ? sql`ORDER BY ${joinStatements(sorting, ', ')}`
          : sql``;
      const joinsToSort = [
        ...new Set(orderBy.map((o) => joinsByColumn.get(o.column))),
      ].filter((join) => join !== undefined);

      // Find the rows of the page first, joined only with the tables in the
      // sort, and then join all tables for those rows. Else Postgres can join
      // every row of the table, and make the values to show, before it sorts
      // or skips them. Each join finds at most one row, as a foreign key points
      // to a unique column. Only a table that others inherit from can give
      // more, and then the page is longer than the limit. A join can change
      // the order, so ORDER BY is there twice.
      const statement =
        joins.length > 0
          ? sql`
              SELECT ${fields}
              FROM (
                SELECT ${sourceTable}.*
                FROM ${from} ${joinStatements(joinsToSort, ' ')}
                ${where} ${order} ${pageOfRows}
              ) ${sourceTable} ${joinStatements(joins, ' ')}
              ${order}
            `
          : sql`SELECT ${fields} FROM ${from} ${where} ${order} ${pageOfRows}`;

      return withValuesFromUrl(() => postgres.all<UnknownTableRow>(statement));
    },
  );

  /**
   * Get a row. `?values=form` gives the values as the form edits them.
   */
  router.get(
    '/api/tables/:table/:pk',
    { query: type({ values: "'form'?" }) },
    async (req) => {
      const table = req.params.table;
      const definition = await getTable(
        table,
        postgres.connectionString,
        postgres,
      );
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const statement = sql`
        SELECT ${selectColumns(definition, { forForm: req.query.values === 'form' })}
        FROM ${qualifiedTable(definition)} ${sourceTable}
        WHERE ${sourceColumn(primaryKey)} = ${req.params.pk}
      `;

      return postgres.get<UnknownTableRow>(statement);
    },
  );

  /**
   * Create a new row in the table.
   */
  router.post(
    '/api/tables/:table',
    { request: unknownTableRow },
    async (req) => {
      const table = req.params.table;
      const definition = await getTable(
        table,
        postgres.connectionString,
        postgres,
      );
      const primaryKey = definition.primaryKey;

      const data = { ...req.body };

      for (const column of definition.columnNames) {
        const metadata = definition.columnMetadata[column];
        if (metadata.isGenerated || metadata.isIdentity) {
          delete data[column];
        }
      }
      if (primaryKey && (data[primaryKey] == null || data[primaryKey] === '')) {
        delete data[primaryKey];
      }
      const invalidColumns = Object.keys(data).filter(
        (column) => !definition.columnNames.includes(column),
      );
      if (invalidColumns.length > 0) {
        throw BadRequest(`Invalid columns: ${invalidColumns.join(', ')}`);
      }

      const statement =
        Object.keys(data).length > 0
          ? sql`INSERT INTO ${qualifiedTable(definition)} AS ${sourceTable} ${sql.spreadInsert(data)} RETURNING ${selectColumns(definition)}`
          : sql`INSERT INTO ${qualifiedTable(definition)} AS ${sourceTable} DEFAULT VALUES RETURNING ${selectColumns(definition)}`;

      return postgres.first(statement);
    },
  );

  /**
   * Update a row in the table.
   */
  router.put(
    '/api/tables/:table/:pk',
    { request: unknownTableRow },
    async (req) => {
      const table = req.params.table;
      const pk = req.params.pk;
      const definition = await getTable(
        table,
        postgres.connectionString,
        postgres,
      );
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const updatedAtColumns = definition.columnNames.filter(
        (column) =>
          ['updated_at', 'modified_time'].includes(column) &&
          !definition.columnMetadata[column].isGenerated &&
          !definition.columnMetadata[column].isIdentity,
      );

      const data: UnknownTableRow = {
        ...req.body,
      };
      delete data[primaryKey];
      for (const column of definition.columnNames) {
        const metadata = definition.columnMetadata[column];
        if (metadata.isGenerated || metadata.isIdentity) {
          delete data[column];
        }
      }

      const invalidColumns = Object.keys(data).filter(
        (column) => !definition.columnNames.includes(column),
      );
      if (invalidColumns.length > 0) {
        throw BadRequest(`Invalid columns: ${invalidColumns.join(', ')}`);
      }

      if (Object.keys(data).length === 0 && updatedAtColumns.length === 0) {
        throw BadRequest('No values to update');
      }

      return await postgres.transaction(async () => {
        // Lock the row even when there are no times to compare. RETURNING
        // below gives us the full row after the edit.
        const sent = updatedAtColumns.filter((column) => column in data);
        const current = await postgres.get<UnknownTableRow>(sql`
          SELECT ${sent.length ? selectFields(definition, sent) : sql`1`}
          FROM ${qualifiedTable(definition)} ${sourceTable}
          WHERE ${sourceColumn(primaryKey)} = ${pk}
          FOR UPDATE
        `);

        // A value the user changed is kept, else it is set to the time now.
        for (const column of updatedAtColumns) {
          if (!(column in data) || isSameTime(data[column], current[column])) {
            data[column] = sql.raw('NOW()');
          }
        }

        return postgres.get(sql`
          UPDATE ${qualifiedTable(definition)} ${sourceTable}
          SET ${sql.spreadUpdate(data)}
          WHERE ${sourceColumn(primaryKey)} = ${pk}
          RETURNING ${selectColumns(definition)}
        `);
      });
    },
  );

  router.delete('/api/tables/:table/:pk', {}, async (req) => {
    const table = req.params.table;
    const pk = req.params.pk;
    const definition = await getTable(
      table,
      postgres.connectionString,
      postgres,
    );
    const primaryKey = definition.primaryKey;

    if (!primaryKey) {
      throw BadRequest(`Table ${table} has no primary key`);
    }

    const statement = sql`
        DELETE FROM ${qualifiedTable(definition)}
        WHERE ${sql.identifier(primaryKey)} = ${pk}
      `;

    await postgres.query(statement);

    return 204;
  });

  router.use(serveClientFiles(clientDir));

  // Every other GET gets the client. '/{*splat}' also matches '/'.
  router.get('/{*splat}', {}, async (req, res) => {
    const content = await fs.readFile(indexHtml, 'utf-8');
    const title = escapeHtml(uiOptions.title ?? 'Posterboi');
    // Without a valid URL the page still loads, and shows the API error.
    const database = URL.canParse(postgres.connectionString)
      ? getDatabaseName(postgres.connectionString)
      : '';

    return content
      .replace(
        /{{ csrf_token }}/g,
        generateCsrfToken(req, res, { replaceInvalid: true }),
      )
      .replace(/{{ basename }}/g, escapeHtml(clientBasename))
      .replace(/{{ base_href }}/g, escapeHtml(baseHref))
      .replace(/{{ database }}/g, () => escapeHtml(database))
      .replace(/{{ title }}/g, title);
  });

  return router;
}
