import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  BadRequest,
  createPostgres,
  generateCsrfToken,
  joinStatements,
  route,
  sql,
  type SqlStatement,
  validateQuery,
} from '@devmoods/express-extras';
import express from 'express';

import { getTable, readTables } from './structure.js';
import {
  counter,
  parseOrderBy,
  queryParamToArray,
  stripIdentifier,
} from './utils.js';
import { type UnknownTableRow } from '../types.js';

export interface AdminRouterOptions {
  postgres?: ReturnType<typeof createPostgres>;
  basename?: string;
  indexHtml?: string;
  uiOptions?: AdminUIOptions;
}

export interface AdminUIOptions {
  title?: string;
}

export function createRouter({
  postgres: defaultPostgres,
  basename = '/admin',
  indexHtml = 'node_modules/@devmoods/postgres-admin/dist/client/_index.html',
  uiOptions = {},
}: AdminRouterOptions) {
  const postgres = defaultPostgres ?? createPostgres();
  const app = express.Router();
  if (!basename.startsWith('/')) {
    throw new Error(`Option 'basename' must start with a slash /`);
  }
  app.get(
    '/api/tables',
    route(async () => {
      const { databaseName, tables } = await readTables();
      const rowCounts = Object.fromEntries(
        await Promise.all(
          tables.map(async (table) => {
            return [
              table.tableName,
              await postgres
                .get<{
                  count: string;
                }>(sql`SELECT COUNT(*) FROM ${sql.identifier(table.tableName)}`)
                .then((r) => +r.count),
            ];
          }),
        ),
      );
      return {
        databaseName,
        tables,
        rowCounts,
      };
    }),
  );

  app.get(
    '/api/tables/:table/suggestions/:column',
    route(async (req) => {
      const table = stripIdentifier(req.params.table);
      const definition = await getTable(table);
      const column = stripIdentifier(req.params.column);

      if (!definition.columnNames.includes(column)) {
        throw BadRequest(
          `Invalid column ${column}. Must be one of: ${definition.columnNames.join(', ')}`,
        );
      }

      const statement = sql`
        SELECT DISTINCT ${sql.identifier(column)}, *
        FROM ${sql.identifier(table)}
        LIMIT 500
      `;

      return postgres.all(statement);
    }),
  );

  app.get(
    '/api/tables/:table',
    validateQuery({
      type: 'object',
      properties: {
        order: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        limit: { type: 'number', minimum: 1, maximum: 1000 },
        page: { type: 'number' },
        search: { type: 'string' },
      },
      required: [],
    }),
    route(async (req) => {
      const table = stripIdentifier(req.params.table);
      const orders = queryParamToArray(req.query.order);
      const limit = parseInt((req.query.limit ?? '50') as string);
      const page = parseInt((req.query.page ?? '1') as string);
      const search = String(req.query.search || '');

      const definition = await getTable(table);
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

      const fieldsToSelect = [sql`${sql.identifier(table)}.*`];

      const foreignTables = Object.fromEntries(
        await Promise.all(
          definition.columnNames
            .flatMap((column) => {
              const metadata = definition.columnMetadata[column];
              return metadata.foreignKeys.map((x) => x.table);
            })
            .map(async (t) => [t, await getTable(t)] as const),
        ),
      );

      const aliasCounter = counter();

      const joins: SqlStatement[] = [];
      for (const column of definition.columnNames) {
        const metadata = definition.columnMetadata[column];
        for (const {
          table: fkTable,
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
              LEFT JOIN ${sql.identifier(fkTable)} ${sql.identifier(alias)}
              ON ${sql.identifier(alias)}.${sql.identifier(fkColumn)} = ${sql.identifier(table)}.${sql.identifier(column)}`,
          );
        }
      }

      const statement = sql`
        SELECT ${joinStatements(fieldsToSelect, ', ')}
        FROM ${sql.identifier(table)} ${joinStatements(joins, ' ')}
      `;

      if (search && search.length > 2) {
        statement.append(' WHERE ');
        statement.append(
          joinStatements(
            definition.columnNames.map(
              (c) =>
                sql`${sql.identifier(table)}.${sql.identifier(c)}::text ILIKE ${`%${search}%`}`,
            ),
            ' OR ',
          ),
        );
      }

      if (orderBy.length > 0) {
        statement.append(sql` ORDER BY `);
        statement.append(
          joinStatements(
            orderBy.map(
              (o) =>
                sql`${sql.identifier(table)}.${sql.identifier(o.column)} ${sql.raw(o.direction)}`,
            ),
            ', ',
          ),
        );
      } else if (definition.primaryKey) {
        statement.append(
          sql` ORDER BY ${sql.identifier(table)}.${sql.identifier(definition.primaryKey)}`,
        );
      }

      statement.append(sql` LIMIT ${limit} OFFSET ${limit * (page - 1)}`);

      return await postgres.all<UnknownTableRow>(statement);
    }),
  );

  app.get(
    '/api/tables/:table/:pk',
    route(async (req) => {
      const table = stripIdentifier(req.params.table);
      const definition = await getTable(table);
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const statement = sql`
        SELECT *
        FROM ${sql.identifier(table)}
        WHERE ${sql.identifier(primaryKey)} = ${req.params.pk}
      `;

      return postgres.first<UnknownTableRow>(statement);
    }),
  );

  /**
   * Create a new row in the table.
   */
  app.post(
    '/api/tables/:table',
    route<UnknownTableRow>(async (req) => {
      const table = stripIdentifier(req.params.table);
      const definition = await getTable(table);
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const { [primaryKey]: pk, ...data } = req.body;

      const statement = sql`
        INSERT INTO ${sql.identifier(table)}
        ${sql.spreadInsert(data)}
      `;

      return postgres.first(statement);
    }),
  );

  /**
   * Update a row in the table.
   */
  app.put(
    '/api/tables/:table/:pk',
    route<UnknownTableRow>(async (req) => {
      const table = stripIdentifier(req.params.table);
      const pk = req.params.pk;
      const definition = await getTable(table);
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const updatedAtColumns = definition.columnNames.filter((c) =>
        ['updated_at', 'modified_time'].includes(c),
      );

      const data = {
        ...req.body,
      };

      for (const updateAtColumn of updatedAtColumns) {
        data[updateAtColumn] = sql.raw('NOW()');
      }

      return await postgres.transaction(async () => {
        await postgres.get(sql`
          SELECT * FROM ${sql.identifier(table)}
          WHERE ${sql.identifier(primaryKey)} = ${req.params.pk}
          FOR UPDATE
        `);

        return postgres.get(sql`
          UPDATE ${sql.identifier(table)}
          SET ${sql.spreadUpdate(data)}
          WHERE ${sql.identifier(primaryKey)} = ${pk}
          RETURNING *
        `);
      });
    }),
  );

  app.delete(
    '/api/tables/:table/:pk',
    route(async (req) => {
      const table = stripIdentifier(req.params.table);
      const pk = parseInt(req.params.pk);
      const definition = await getTable(table);
      const primaryKey = definition.primaryKey;

      if (!primaryKey) {
        throw BadRequest(`Table ${table} has no primary key`);
      }

      const statement = sql`
        DELETE FROM ${sql.identifier(table)}
        WHERE ${sql.identifier(primaryKey)} = ${pk}
      `;

      await postgres.query(statement);

      return 204;
    }),
  );

  app.use(
    express.static(
      path.resolve('node_modules/@devmoods/postgres-admin/dist/client'),
    ),
  );

  app.get(
    '*',
    route(async (req, res) => {
      const content = await fs.readFile(indexHtml, 'utf-8');
      return content
        .replace(/{{ csrf_token }}/g, generateCsrfToken(req, res))
        .replace(/{{ basename }}/g, basename.slice(1))
        .replace(/{{ title }}/g, uiOptions.title ?? 'Posterboi');
    }),
  );

  return app;
}
