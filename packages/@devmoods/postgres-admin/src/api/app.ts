import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  BadRequest,
  createPostgres,
  generateCsrfToken,
  joinStatements,
  sql,
  type SqlStatement,
  staticMiddleware,
  createRouter,
  route,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { getTable, readTables } from './structure.js';
import { counter, parseOrderBy, queryParamToArray } from './utils.js';

import { normalizeBasename } from '../basename.js';
import { type TableDefinition, type UnknownTableRow } from '../types.js';

export interface AdminRouterOptions {
  postgres?: ReturnType<typeof createPostgres>;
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

function qualifiedTable(table: TableDefinition) {
  return sql`${sql.identifier(table.schemaName)}.${sql.identifier(table.tableName)}`;
}

export function createAdminRouter({
  postgres: defaultPostgres,
  basename = '/admin',
  indexHtml = 'node_modules/@devmoods/postgres-admin/dist/client/_index.html',
  uiOptions = {},
}: AdminRouterOptions) {
  const postgres = defaultPostgres ?? createPostgres();
  const router = createRouter();

  if (!basename.startsWith('/')) {
    throw new Error(`Option 'basename' must start with a slash /`);
  }
  const clientBasename = normalizeBasename(basename);

  const unknownTableRow = type('Record<string, unknown>');

  router.get('/api/tables', {}, async () => {
    const { databaseName, tables } = await readTables(
      postgres.connectionString,
    );
    const tableCounts = await Promise.all(
      tables.map(async (table) => {
        return [
          table,
          await postgres
            .get<{
              count: string;
            }>(sql`SELECT COUNT(*) FROM ${qualifiedTable(table)}`)
            .then((r) => +r.count),
        ] as const;
      }),
    );
    const rowCounts = Object.fromEntries(
      tableCounts.flatMap(([table, count]) => [
        [table.tableId, count],
        ...(table.schemaName === 'public'
          ? ([[table.tableName, count]] as const)
          : []),
      ]),
    );
    return {
      databaseName,
      tables,
      rowCounts,
    };
  });

  router.get('/api/tables/:table/suggestions/:column', {}, async (req) => {
    const table = req.params.table;
    const definition = await getTable(table, postgres.connectionString);
    const column = req.params.column;

    if (!definition.columnNames.includes(column)) {
      throw BadRequest(
        `Invalid column ${column}. Must be one of: ${definition.columnNames.join(', ')}`,
      );
    }

    const statement = sql`
        SELECT *
        FROM ${qualifiedTable(definition)}
      `;
    statement.append(sql` ORDER BY ${sql.identifier(column)} LIMIT 500`);

    return postgres.all(statement);
  });

  router.get(
    '/api/tables/:table',
    {
      query: type({
        order: 'string|string[]?',
        limit: 'string.numeric?',
        page: 'string.numeric?',
        search: 'string?',
      }),
    },
    async (req) => {
      const table = req.params.table;
      const orders = queryParamToArray(req.query.order);
      const limit = parseInt((req.query.limit ?? '50') as string);
      const page = parseInt((req.query.page ?? '1') as string);
      const search = String(req.query.search || '');

      if (limit < 1 || limit > 500) {
        throw BadRequest('Limit must be between 1 and 500');
      }
      if (page < 1) {
        throw BadRequest('Page must be 1 or greater');
      }

      const definition = await getTable(table, postgres.connectionString);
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

      const fieldsToSelect = [sql`${sql.identifier('__source')}.*`];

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
          const foreignColumns = foreignTables[fkTable].columnNames;
          const prefix = column.replace(/_id$/, '');

          for (const foreignColumn of foreignColumns) {
            fieldsToSelect.push(
              sql`${sql.identifier(alias)}.${sql.identifier(foreignColumn)} AS ${sql.identifier(`${prefix}__${foreignColumn}`)}`,
            );
          }

          joins.push(
            sql`
              LEFT JOIN ${qualifiedTable(foreignTables[fkTable])} ${sql.identifier(alias)}
              ON ${sql.identifier(alias)}.${sql.identifier(fkColumn)} = ${sql.identifier('__source')}.${sql.identifier(column)}`,
          );
        }
      }

      const statement = sql`
        SELECT ${joinStatements(fieldsToSelect, ', ')}
        FROM ${qualifiedTable(definition)} ${sql.identifier('__source')} ${joinStatements(joins, ' ')}
      `;

      if (search && search.length > 2) {
        statement.append(' WHERE ');
        statement.append(
          joinStatements(
            definition.columnNames.map(
              (c) =>
                sql`${sql.identifier('__source')}.${sql.identifier(c)}::text ILIKE ${`%${search}%`}`,
            ),
            ' OR ',
          ),
        );
      }

      if (orderBy.length > 0) {
        statement.append(sql` ORDER BY `);
        statement.append(
          joinStatements(
            orderBy.map((o) => {
              const column = definition.columnNames.includes(o.column)
                ? sql`${sql.identifier('__source')}.${sql.identifier(o.column)}`
                : sql`${sql.identifier(o.column)}`;
              return sql`${column} ${sql.raw(o.direction)}`;
            }),
            ', ',
          ),
        );
      } else if (definition.primaryKey) {
        statement.append(
          sql` ORDER BY ${sql.identifier('__source')}.${sql.identifier(definition.primaryKey)}`,
        );
      }

      statement.append(sql` LIMIT ${limit} OFFSET ${limit * (page - 1)}`);

      return await postgres.all<UnknownTableRow>(statement);
    },
  );

  router.get('/api/tables/:table/:pk', {}, async (req) => {
    const table = req.params.table;
    const definition = await getTable(table, postgres.connectionString);
    const primaryKey = definition.primaryKey;

    if (!primaryKey) {
      throw BadRequest(`Table ${table} has no primary key`);
    }

    const statement = sql`
        SELECT *
        FROM ${qualifiedTable(definition)}
        WHERE ${sql.identifier(primaryKey)} = ${req.params.pk}
      `;

    return postgres.get<UnknownTableRow>(statement);
  });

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
          ? sql`INSERT INTO ${qualifiedTable(definition)} ${sql.spreadInsert(data)} RETURNING *`
          : sql`INSERT INTO ${qualifiedTable(definition)} DEFAULT VALUES RETURNING *`;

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

      const data: Record<string, any> = {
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

      for (const updateAtColumn of updatedAtColumns) {
        data[updateAtColumn] = sql.raw('NOW()');
      }

      if (Object.keys(data).length === 0) {
        throw BadRequest('No values to update');
      }

      return await postgres.transaction(async () => {
        await postgres.get(sql`
          SELECT * FROM ${qualifiedTable(definition)}
          WHERE ${sql.identifier(primaryKey)} = ${req.params.pk}
          FOR UPDATE
        `);

        return postgres.get(sql`
          UPDATE ${qualifiedTable(definition)}
          SET ${sql.spreadUpdate(data)}
          WHERE ${sql.identifier(primaryKey)} = ${pk}
          RETURNING *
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

  router.use(
    staticMiddleware(
      path.resolve('node_modules/@devmoods/postgres-admin/dist/client'),
    ),
  );

  // Every other GET gets the client. Not router.get('*'): Express 5 needs a
  // named wildcard there, and Express 4 does not know that syntax.
  router.use(
    (req, res, next) =>
      req.method === 'GET' || req.method === 'HEAD' ? next() : next('router'),
    route(async (req, res) => {
      const content = await fs.readFile(indexHtml, 'utf-8');
      const title = escapeHtml(uiOptions.title ?? 'Posterboi');
      return content
        .replace(
          /{{ csrf_token }}/g,
          generateCsrfToken(req as any, res, { replaceInvalid: true }),
        )
        .replace(/{{ basename }}/g, escapeHtml(clientBasename))
        .replace(/{{ title }}/g, title);
    }),
  );

  return router.getRouter();
}
