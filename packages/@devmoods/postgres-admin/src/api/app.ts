import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BadRequest,
  type createPostgres,
  generateCsrfToken,
  getLogger,
  joinStatements,
  sql,
  type SqlStatement,
  staticMiddleware,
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
import { getTable, readTables } from './structure.js';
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

const logger = getLogger();

/** A button on each row of a table, that runs a function of the app. */
export interface AdminAction {
  /** The text on the button. Each action of a table has its own. */
  name: string;
  /**
   * Gets the primary key of the row, as text. It runs outside a transaction.
   * The user sees the message of a 4xx error that it throws.
   */
  run: (id: string) => unknown;
}

export interface AdminRouterOptions {
  postgres: ReturnType<typeof createPostgres>;
  basename?: string;
  /** By table, with the schema in the name, like `public.bookings`. */
  actions?: Record<`${string}.${string}`, AdminAction[]>;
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

/** Compares a time from the request body with one from `selectColumns()`. */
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
  actions = {},
  indexHtml = path.join(clientDir, '_index.html'),
  uiOptions = {},
}: AdminRouterOptions) {
  const router = createRouter();

  if (!basename.startsWith('/')) {
    throw new Error(`Option 'basename' must start with a slash /`);
  }

  const rowActions = new Map(Object.entries(actions));

  for (const [tableId, tableActions] of rowActions) {
    if (new Set(tableActions.map((x) => x.name)).size < tableActions.length) {
      throw new Error(`Two actions of ${tableId} have the same name`);
    }
  }

  const clientBasename = normalizeBasename(basename);
  // Relative asset URLs must resolve from the mount path, also on a reload
  // of a nested URL like /admin/public.users/edit/1.
  const baseHref = clientBasename ? `/${clientBasename}/` : '/';

  const unknownTableRow = type('Record<string, unknown>');

  router.get('/api/tables', {}, async () => {
    const { databaseName, tables } = await readTables(
      postgres.connectionString,
    );
    const { rowCounts, estimated } = await countRows(postgres, tables);
    // Public tables can also be named without the schema.
    const keys = (table: TableDefinition) =>
      table.schemaName === 'public'
        ? [table.tableId, table.tableName]
        : [table.tableId];

    // The admin still works without them, so that a renamed table does not
    // take it down.
    for (const tableId of rowActions.keys()) {
      if (!tables.some((x) => x.tableId === tableId && x.primaryKey)) {
        logger.error(
          `No table ${tableId} with a primary key of one column, so its actions are not shown`,
        );
      }
    }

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
      rowActions: Object.fromEntries(
        [...rowActions].map(([tableId, tableActions]) => [
          tableId,
          tableActions.map((action) => action.name),
        ]),
      ),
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
      const definition = await getTable(table, postgres.connectionString);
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

      const fields = columns.map(
        (column) =>
          sql`${selectValue(definition.columnMetadata[column], sourceColumn(column))} AS ${sql.identifier(column)}`,
      );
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
        SELECT ${joinStatements(fields, ', ')}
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
    const definition = await getTable(table, postgres.connectionString);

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

      const definition = await getTable(table, postgres.connectionString);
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
                [t, await getTable(t, postgres.connectionString)] as const,
            ),
        ),
      );

      const aliasCounter = counter();

      const joins: SqlStatement[] = [];

      for (const column of definition.columnNames) {
        const metadata = definition.columnMetadata[column];

        for (const {
          tableId: fkTable,
          column: fkColumn,
        } of metadata.foreignKeys) {
          const alias = `${fkTable}_${aliasCounter.get(fkTable)}`;
          const foreignTable = foreignTables[fkTable];
          const prefix = column.replace(/_id$/, '');

          for (const foreignColumn of foreignTable.columnNames) {
            const name = `${prefix}__${foreignColumn}`;
            const value = sql`${sql.identifier(alias)}.${sql.identifier(foreignColumn)}`;

            if (!orderColumns.has(name)) {
              orderColumns.set(name, value);
            }
            fieldsToSelect.push(
              sql`${selectValue(foreignTable.columnMetadata[foreignColumn], value)} AS ${sql.identifier(name)}`,
            );
          }

          joins.push(
            sql`
              LEFT JOIN ${qualifiedTable(foreignTable)} ${sql.identifier(alias)}
              ON ${sql.identifier(alias)}.${sql.identifier(fkColumn)} = ${sourceColumn(column)}`,
          );
        }
      }

      const statement = sql`
        SELECT ${joinStatements(fieldsToSelect, ', ')}
        FROM ${qualifiedTable(definition)} ${sourceTable} ${joinStatements(joins, ' ')}
      `;

      if (conditions.length > 0) {
        statement.append(sql` WHERE ${joinStatements(conditions, ' AND ')}`);
      }

      if (orderBy.length > 0) {
        statement.append(sql` ORDER BY `);
        statement.append(
          joinStatements(
            orderBy.map(
              (o) =>
                // oxlint-disable-next-line devmoods/sql-raw-literal -- parseOrderBy() gives 'ASC' or 'DESC'
                sql`${orderColumns.get(o.column)!} ${sql.raw(o.direction)}`,
            ),
            ', ',
          ),
        );
      } else if (definition.primaryKey) {
        statement.append(sql` ORDER BY ${sourceColumn(definition.primaryKey)}`);
      }

      statement.append(sql` LIMIT ${limit} OFFSET ${limit * (page - 1)}`);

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
      const definition = await getTable(table, postgres.connectionString);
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
      const definition = await getTable(table, postgres.connectionString);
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
      const definition = await getTable(table, postgres.connectionString);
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
        const current = await postgres.get<UnknownTableRow>(sql`
          SELECT ${selectColumns(definition)}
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
    const definition = await getTable(table, postgres.connectionString);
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

  /** Runs an action of the app on the row. */
  router.post(
    '/api/tables/:table/:pk/actions',
    { request: type({ name: 'string' }) },
    async (req) => {
      const { table, pk } = req.params;
      const definition = await getTable(table, postgres.connectionString);
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const action = rowActions
        .get(definition.tableId)
        ?.find((x) => x.name === req.body.name);

      if (!action) {
        throw BadRequest(`Table ${table} has no action ${req.body.name}`);
      }

      const row = await postgres.get<{ id: string }>(sql`
        SELECT ${sourceColumn(primaryKey)}::text AS id
        FROM ${qualifiedTable(definition)} ${sourceTable}
        WHERE ${sourceColumn(primaryKey)} = ${pk}
      `);

      await action.run(row.id);

      return 204;
    },
  );

  router.use(staticMiddleware(clientDir));

  // Every other GET gets the client. '/{*splat}' also matches '/'.
  router.get('/{*splat}', {}, async (req, res) => {
    const content = await fs.readFile(indexHtml, 'utf-8');
    const title = escapeHtml(uiOptions.title ?? 'Posterboi');
    return content
      .replace(
        /{{ csrf_token }}/g,
        generateCsrfToken(req, res, { replaceInvalid: true }),
      )
      .replace(/{{ basename }}/g, escapeHtml(clientBasename))
      .replace(/{{ base_href }}/g, escapeHtml(baseHref))
      .replace(/{{ title }}/g, title);
  });

  return router;
}
