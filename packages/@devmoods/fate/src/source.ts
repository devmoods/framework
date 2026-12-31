import {
  joinStatements,
  sql,
  SqlStatement,
  type Postgres,
} from '@devmoods/postgres';
import {
  dataView,
  FateRequestError,
  list,
  type CountSelection,
  type DataViewOrderBy,
  type MemoSelection,
  type SourceDefinition,
  type SourceOrder,
  type SourcePlan,
  type SourcePlanNode,
  type SourceRegistry,
  type SourceRelation,
} from '@nkzw/fate/server';

/**
 * A fate source for `@devmoods/postgres`: one entry per table, and it turns
 * the selection of a request into queries.
 *
 * - It reads the columns the request selects, and no others. Memo fields read
 *   the fields in their `select`, and `count()` is one grouped query.
 * - Relations take one query per relation and level, not one per row. A list
 *   relation with a page, from `first`, `last` or `maxPageSize`, reads one
 *   more row per parent than the page.
 * - Lists, nested ones too, page with keysets on the order of the list, both
 *   ways. fate adds the id as the last key, so the order is stable.
 * - `scope` is in every read of the table: by id, lists, relations, counts,
 *   and the reads fate does for live views. That is the access control.
 */

type AnyRecord = Record<string, unknown>;
type DataView = SourceDefinition['view'];

export interface PostgresManyRelation {
  kind: 'many';
  /** The field of the child that points to the parent, like `taskId`. */
  foreignKey: string;
  /** The field of the parent it points to. Defaults to `id`. */
  localKey?: string;
  /**
   * The order of the rows, like `list()` takes it. Defaults to the order
   * given to `list()` in the data view. fate adds the id last.
   */
  orderBy?: DataViewOrderBy;
  /** Only the rows that match. The child table is `t`. */
  where?: SqlStatement;
}

export interface PostgresOneRelation {
  kind: 'one';
  /** The field of the parent, like `assigneeId`. */
  localKey: string;
  /** The field of the child it points to. Defaults to `id`. */
  foreignKey?: string;
}

export interface PostgresTable<Context> {
  view: DataView;
  /**
   * The table, like `tasks` or `app.tasks`. Defaults to the key in
   * `tables`.
   */
  table?: string;
  /**
   * The column of a field, when it is not the name of the field. The fields
   * of the view that are `true` are read from the column with their own
   * name otherwise. Keys of relations and fields in the `select` of a memo
   * are columns too.
   */
  columns?: Record<string, string>;
  /**
   * Every field of the view that is a data view must be here. The keys are
   * field names, not columns.
   */
  relations?: Record<string, PostgresManyRelation | PostgresOneRelation>;
  /**
   * The rows the viewer may read, like
   * ``(ctx) => sql`t.owner_id = ${ctx.user?.id ?? null}` ``. The table is
   * `t`. It is in every read of the table. `null` for a table everybody may
   * read in full. It must be given, so a scope is not forgotten.
   */
  scope: ((ctx: Context) => SqlStatement) | null;
  /**
   * Which ids can be the id of a row. Other ids, from the client, find no
   * row, without a query: a text that is not a uuid would make Postgres
   * throw for a `uuid` column, and abort the transaction. Defaults to uuids.
   */
  isId?: (id: string) => boolean;
}

export interface PostgresSourcesOptions<Context> {
  postgres: Postgres;
  /** One entry per data view. Two views of one table are two entries. */
  tables: Record<string, PostgresTable<Context>>;
  /**
   * fate sends errors from reads as "Internal server error", and does not
   * log them unless `createFateServer()` has an `onError`. Log them here, or
   * turn them into a `FateRequestError`.
   */
  mapError?: (error: unknown) => unknown;
}

/** The connection `extra`: more filters for a list. The table is `t`. */
export interface PostgresConnectionExtra {
  where?: SqlStatement;
}

interface TableConfig<Context> {
  name: string;
  view: DataView;
  table: SqlStatement;
  columns: Record<string, string>;
  relations: Record<string, PostgresManyRelation | PostgresOneRelation>;
  scope: ((ctx: Context) => SqlStatement) | null;
  isId: (id: string) => boolean;
}

type Source<Context> = SourceDefinition<AnyRecord, TableConfig<Context>>;

// The context is only passed through, so the plans are not typed with it
type Plan = SourcePlan<AnyRecord, any>;
type PlanNode = SourcePlanNode<any, unknown>;

const isRecord = (value: unknown): value is AnyRecord =>
  typeof value === 'object' && value !== null;

const isCount = (value: MemoSelection): value is CountSelection =>
  value.kind === 'count';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The default of `isId`. */
export const isUuid = (id: string) => UUID.test(id);

/** `[{ createdAt: 'desc' }]` as fate's sources want it. */
function toSourceOrder(orderBy: DataViewOrderBy | undefined): SourceOrder {
  return (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap(
    (entry) =>
      Object.entries(entry).map(([field, direction]) => ({ field, direction })),
  );
}

/**
 * The `orderBy` given to `list()`. fate keeps it under a symbol it does not
 * export, so it is found by the name of the symbol.
 */
function listOrder(view: DataView): DataViewOrderBy | undefined {
  const key = Object.getOwnPropertySymbols(view).find(
    (symbol) => symbol.description === '__fate__DataViewListOptions',
  );
  const options = key
    ? (view as unknown as Record<symbol, { orderBy?: DataViewOrderBy }>)[key]
    : undefined;
  return options?.orderBy;
}

let listOrdersReadable: boolean | undefined;

/** False when a new version of fate keeps the order of `list()` elsewhere. */
function canReadListOrders() {
  listOrdersReadable ??=
    listOrder(
      list(dataView<{ id: string }>('Probe')({ id: true }), {
        orderBy: { id: 'asc' },
      }),
    ) !== undefined;
  return listOrdersReadable;
}

const tableName = (name: string) =>
  joinStatements(
    name.split('.').map((part) => sql`${sql.identifier(part)}`),
    '.',
  );

export function createPostgresSources<Context>({
  postgres,
  tables,
  mapError = (error) => error,
}: PostgresSourcesOptions<Context>) {
  const sources = Object.entries(tables).map(
    ([name, config]): Source<Context> => {
      if (config.scope === undefined) {
        throw new Error(
          `tables.${name} has no scope. Give the rows the viewer may read, or scope: null for a table everybody may read.`,
        );
      }
      return {
        adapter: {
          name,
          view: config.view,
          table: tableName(config.table ?? name),
          columns: config.columns ?? {},
          relations: config.relations ?? {},
          scope: config.scope,
          isId: config.isId ?? isUuid,
        },
        id: 'id',
        // The cursors of nested lists are in the SQL, see `loadRelation`
        nestedCursorApplied: true,
        view: config.view,
      };
    },
  );
  const byFields = new Map<unknown, Source<Context>>();

  for (const source of sources) {
    const other = byFields.get(source.view.fields);
    if (other) {
      throw new Error(
        `tables.${source.adapter!.name} and tables.${other.adapter!.name} have the same fate view`,
      );
    }
    byFields.set(source.view.fields, source);
  }

  const getSource = <Item extends AnyRecord = AnyRecord>(
    target: DataView | SourceDefinition<Item, unknown>,
  ): SourceDefinition<Item, unknown> => {
    if ('id' in target && 'view' in target) {
      return target;
    }
    const source = byFields.get((target as DataView).fields);
    if (!source) {
      throw new Error(
        `No table is registered for the fate view ${(target as DataView).typeName}`,
      );
    }
    return source as unknown as SourceDefinition<Item, unknown>;
  };

  // The relations, now that all sources are there
  for (const source of sources) {
    const config = source.adapter!;
    const where = `tables.${config.name}`;

    for (const [field, value] of Object.entries(config.view.fields)) {
      if (
        isRecord(value) &&
        'fields' in value &&
        !Object.hasOwn(config.relations, field)
      ) {
        throw new Error(
          `${config.view.typeName}.${field} is a data view. Add it to ${where}.relations.`,
        );
      }
    }
    const relations: Record<string, SourceRelation<AnyRecord, unknown>> = {};

    for (const [field, relation] of Object.entries(config.relations)) {
      const fieldView = config.view.fields[field];
      if (!isRecord(fieldView) || !('fields' in fieldView)) {
        throw new Error(
          `${where}.relations.${field}: ${config.view.typeName}.${field} is not a data view`,
        );
      }
      const isList = fieldView.kind === 'list';
      if (isList !== (relation.kind === 'many')) {
        throw new Error(
          `${where}.relations.${field}: ${config.view.typeName}.${field} ${isList ? 'is a list. Use kind: many.' : 'is not a list. Use kind: one.'}`,
        );
      }
      const target = getSource(fieldView as DataView);
      if (relation.kind === 'one') {
        relations[field] = {
          kind: 'one',
          localKey: relation.localKey,
          foreignKey: relation.foreignKey ?? 'id',
          source: target,
        };
        continue;
      }
      const orderBy = relation.orderBy ?? listOrder(fieldView as DataView);
      if (orderBy === undefined && !canReadListOrders()) {
        throw new Error(
          `${where}.relations.${field}: this version of fate keeps the order of list() where @devmoods/fate can not read it. Give the relation an orderBy, or update @devmoods/fate.`,
        );
      }
      relations[field] = {
        kind: 'many',
        localKey: relation.localKey ?? 'id',
        foreignKey: relation.foreignKey,
        orderBy: toSourceOrder(orderBy),
        source: target,
      };
    }
    source.relations = relations as Source<Context>['relations'];
  }

  const configOf = (source: SourceDefinition<AnyRecord, unknown>) =>
    (source as Source<Context>).adapter!;

  function column(config: TableConfig<Context>, field: string) {
    const name = Object.hasOwn(config.columns, field)
      ? config.columns[field]!
      : field;
    return sql`t.${sql.identifier(name)}`;
  }

  /**
   * The fields to read for a node: selected columns, keys of relations, and
   * the columns that memos, resolvers and `authorize.select` need. fate puts
   * those in `selectedFields`, and a memo path in a relation, like
   * `author.name`, in `relations`.
   */
  function fieldsToRead(config: TableConfig<Context>, node: PlanNode) {
    const fields = new Set<string>(['id']);

    for (const path of node.selectedFields) {
      // A memo that selects `{ meta: { color: true } }` reads the column `meta`
      fields.add(path.split('.', 1)[0]!);
    }
    for (const field of node.relations.keys()) {
      const relation = config.relations[field]!;
      fields.add(
        relation.kind === 'one'
          ? relation.localKey
          : (relation.localKey ?? 'id'),
      );
    }
    return fields;
  }

  function selectList(config: TableConfig<Context>, fields: Iterable<string>) {
    return joinStatements(
      [...fields].map(
        (field) => sql`${column(config, field)} AS ${sql.identifier(field)}`,
      ),
      ', ',
    );
  }

  function scopeOf(config: TableConfig<Context>, ctx: Context) {
    return config.scope ? sql`(${config.scope(ctx)})` : sql`true`;
  }

  function orderList(
    config: TableConfig<Context>,
    orderBy: SourceOrder,
    reverse = false,
  ) {
    return joinStatements(
      orderBy.map(({ field, direction }) => {
        const descending = (direction === 'desc') !== reverse;
        return sql`${column(config, field)} ${sql.raw(descending ? 'DESC' : 'ASC')}`;
      }),
      ', ',
    );
  }

  /**
   * The values of the cursor row for the fields of `orderBy`. Read with the
   * scope, so a cursor does not tell if a row you can not see is there.
   */
  async function cursorRow(
    ctx: Context,
    config: TableConfig<Context>,
    orderBy: SourceOrder,
    cursor: unknown,
  ) {
    const row =
      typeof cursor === 'string' && config.isId(cursor)
        ? await postgres.first<AnyRecord>(sql`
            SELECT ${joinStatements(
              // As text: a JS Date has no microseconds, and the row would
              // then come after itself
              orderBy.map(
                ({ field }) =>
                  sql`${column(config, field)}::text AS ${sql.identifier(field)}`,
              ),
              ', ',
            )}
            FROM ${config.table} t
            WHERE ${column(config, 'id')} = ${cursor} AND ${scopeOf(config, ctx)}
          `)
        : undefined;
    if (!row) {
      // fate's cursor is an id. When that row is gone, there is no way to
      // know where the page starts.
      throw new FateRequestError(
        'BAD_REQUEST',
        'The list has changed. Load the page again.',
      );
    }
    for (const { field } of orderBy) {
      if (row[field] === null) {
        throw new Error(
          `${config.view.typeName}.${field} is null in the row of the cursor. Order lists by columns that are not null.`,
        );
      }
    }
    return row;
  }

  /**
   * Rows that come after (or before) `cursor` in `orderBy`.
   *
   * Consecutive columns with the same direction use a row-value comparison
   * `(a, b) > ($1, $2)` so PostgreSQL seeks into a composite B-tree index
   * instead of scanning from the start. When directions alternate (such as
   * `created_at DESC, id ASC`), a leading inclusive bound lets the index skip
   * rows before the cursor's leading key.
   */
  function keyset(
    config: TableConfig<Context>,
    orderBy: SourceOrder,
    cursor: AnyRecord,
    direction: 'forward' | 'backward',
  ) {
    const value = (field: string) => sql`${cursor[field] as string}`;
    const runs: Array<{ fields: string[]; greater: boolean }> = [];

    for (const entry of orderBy) {
      const greater = (direction === 'forward') === (entry.direction === 'asc');
      const previous = runs.at(-1);
      if (previous && previous.greater === greater) {
        previous.fields.push(entry.field);
      } else {
        runs.push({ fields: [entry.field], greater });
      }
    }

    const compare = (fields: string[], greater: boolean, inclusive = false) => {
      const op = inclusive
        ? sql.raw(greater ? '>=' : '<=')
        : sql.raw(greater ? '>' : '<');
      if (fields.length === 1) {
        const field = fields[0]!;
        return sql`${column(config, field)} ${op} ${value(field)}`;
      }
      const cols = joinStatements(
        fields.map((field) => column(config, field)),
        ', ',
      );
      const vals = joinStatements(fields.map(value), ', ');
      return sql`(${cols}) ${op} (${vals})`;
    };

    if (runs.length === 1) {
      return sql`(${compare(runs[0]!.fields, runs[0]!.greater)})`;
    }

    const equalFields: string[] = [];
    const alternatives = runs.map((run) => {
      const equal = equalFields.map(
        (field) => sql`${column(config, field)} = ${value(field)}`,
      );
      equalFields.push(...run.fields);
      return sql`(${joinStatements([...equal, compare(run.fields, run.greater)], ' AND ')})`;
    });
    const leading = compare(runs[0]!.fields, runs[0]!.greater, true);
    return sql`(${leading} AND (${joinStatements(alternatives, ' OR ')}))`;
  }

  /** Reads the relations and counts of `node` for `rows`, in place. */
  async function hydrate(
    ctx: Context,
    config: TableConfig<Context>,
    node: PlanNode,
    rows: AnyRecord[],
  ) {
    if (rows.length === 0) {
      return rows;
    }
    const loads = [
      ...[...node.relations].map(
        ([field, child]) =>
          () =>
            loadRelation(ctx, config, field, child, rows),
      ),
      () => loadCounts(ctx, config, node, rows),
    ];
    // A transaction has one connection. Wait for each read before starting
    // the next one.
    if (postgres.getCurrentTransaction()) {
      for (const load of loads) {
        await load();
      }
    } else {
      await Promise.all(loads.map((load) => load()));
    }
    return rows;
  }

  async function loadRelation(
    ctx: Context,
    config: TableConfig<Context>,
    field: string,
    node: PlanNode,
    rows: AnyRecord[],
  ) {
    const relation = config.relations[field]!;
    const child = configOf(node.source);
    const fields = fieldsToRead(child, node);

    if (relation.kind === 'one') {
      const foreignKey = relation.foreignKey ?? 'id';
      const keys = [
        ...new Set(
          rows
            .map((row) => row[relation.localKey])
            .filter((key) => key !== null && key !== undefined),
        ),
      ];
      const found =
        keys.length === 0
          ? []
          : await postgres.all<AnyRecord>(sql`
              SELECT ${selectList(child, new Set([...fields, foreignKey]))}
              FROM ${child.table} t
              WHERE ${column(child, foreignKey)} = ANY(${keys})
                AND ${scopeOf(child, ctx)}
            `);
      await hydrate(ctx, child, node, found);
      const byKey = new Map(found.map((row) => [row[foreignKey], row]));

      for (const row of rows) {
        row[field] = byKey.get(row[relation.localKey]) ?? null;
      }
      return;
    }

    const localKey = relation.localKey ?? 'id';
    const keys = [...new Set(rows.map((row) => row[localKey]))];
    const orderBy = node.orderBy;
    // fate makes the window from `first`, `last`, `after` and `before`, and
    // `maxPageSize`. No window: the whole list.
    const window = node.window;
    const cursor = window?.cursor;
    const backward = window?.direction === 'backward';
    // fate takes the page from these rows. `take` is one more than the page,
    // which tells it that there are more.
    const take = window?.take ?? null;
    const select = selectList(child, new Set([...fields, relation.foreignKey]));
    // A cursor is for "show more" on one parent, like the tasks of a project
    const after =
      cursor !== undefined
        ? keyset(
            child,
            orderBy,
            await cursorRow(ctx, child, orderBy, cursor),
            backward ? 'backward' : 'forward',
          )
        : null;
    const filters = sql`
      ${scopeOf(child, ctx)}
      ${relation.where ? sql`AND (${relation.where})` : sql``}
      ${after ? sql`AND ${after}` : sql``}
    `;
    let found: AnyRecord[];

    if (take === null) {
      found = await postgres.all<AnyRecord>(sql`
        SELECT ${select} FROM ${child.table} t
        WHERE ${column(child, relation.foreignKey)} = ANY(${keys})
          AND ${filters}
        ORDER BY ${orderList(child, orderBy)}
      `);
    } else if (keys.length === 1) {
      found = await postgres.all<AnyRecord>(sql`
        SELECT ${select} FROM ${child.table} t
        WHERE ${column(child, relation.foreignKey)} = ${keys[0]}
          AND ${filters}
        ORDER BY ${orderList(child, orderBy, backward)}
        LIMIT ${take}
      `);
    } else {
      // CASE WHEN false gives `keys` the column's array type at parse time,
      // and Postgres folds the branch away before planning.
      found = await postgres.all<AnyRecord>(sql`
        SELECT __fate_child.*
        FROM unnest(
          CASE WHEN false
            THEN ARRAY[(SELECT ${column(child, relation.foreignKey)} FROM ${child.table} t LIMIT 1)]
            ELSE ${keys}
          END
        ) AS __fate_parents(__key)
        JOIN LATERAL (
          SELECT ${select} FROM ${child.table} t
          WHERE ${column(child, relation.foreignKey)} = __fate_parents.__key
            AND ${filters}
          ORDER BY ${orderList(child, orderBy, backward)}
          LIMIT ${take}
        ) __fate_child ON true
      `);
    }

    await hydrate(ctx, child, node, found);
    const byParent = new Map<unknown, AnyRecord[]>();

    for (const row of found) {
      const parent = row[relation.foreignKey];
      const siblings = byParent.get(parent);
      if (siblings) {
        siblings.push(row);
      } else {
        byParent.set(parent, [row]);
      }
    }
    if (take !== null && backward) {
      for (const siblings of byParent.values()) {
        siblings.reverse();
      }
    }
    for (const row of rows) {
      row[field] = byParent.get(row[localKey]) ?? [];
    }
  }

  /** The filter of `count(relation, { where })`. */
  function countFilter(
    config: TableConfig<Context>,
    child: TableConfig<Context>,
    count: CountSelection,
  ): SqlStatement {
    const where = count.where;
    if (where === undefined) {
      return sql``;
    }
    if (where instanceof SqlStatement) {
      return sql`AND (${where})`;
    }
    if (!isRecord(where) || 'getSQL' in where) {
      throw new Error(
        `count('${count.relation}') on ${config.view.typeName}: where must be an object of fields and values, or sql\`\``,
      );
    }
    const filters = Object.entries(where).map(([field, value]) =>
      value === null
        ? sql`${column(child, field)} IS NULL`
        : sql`${column(child, field)} = ${value}`,
    );
    return filters.length > 0
      ? sql`AND ${joinStatements(filters, ' AND ')}`
      : sql``;
  }

  function canReadCountsTogether(size: number) {
    if (size < 2 || postgres.getCurrentTransaction()) {
      return false;
    }
    // Opening a connection can take longer than a count. Other reads may
    // already be waiting for some of the idle connections.
    const pool = postgres.getCurrentPool();
    return pool.idleCount - pool.waitingCount >= size;
  }

  /** `count('tasks', { where })` in memo fields, as `_count.tasks`. */
  async function loadCounts(
    ctx: Context,
    config: TableConfig<Context>,
    node: PlanNode,
    rows: AnyRecord[],
  ) {
    const counts = [...node.computeds.values()].flatMap((computed) =>
      Object.values(computed.select ?? {}).filter(isCount),
    );
    if (counts.length === 0) {
      return;
    }
    const seen = new Set<string>();

    async function read(count: CountSelection) {
      const relation = Object.hasOwn(config.relations, count.relation)
        ? config.relations[count.relation]
        : undefined;
      if (relation?.kind !== 'many') {
        throw new Error(
          `count('${count.relation}') on ${config.view.typeName} needs a many relation`,
        );
      }
      // fate reads one `_count.<relation>`, so two counts of the same
      // relation with different filters would overwrite each other
      if (seen.has(count.relation)) {
        throw new Error(
          `Only one count('${count.relation}') per view is supported on ${config.view.typeName}`,
        );
      }
      seen.add(count.relation);
      const child = configOf(
        getSource(config.view.fields[count.relation] as DataView),
      );
      const localKey = relation.localKey ?? 'id';
      const keys = [...new Set(rows.map((row) => row[localKey]))];
      const found = await postgres.all<{ parent: unknown; count: number }>(sql`
        SELECT ${column(child, relation.foreignKey)} AS parent, count(*)::int AS count
        FROM ${child.table} t
        WHERE ${column(child, relation.foreignKey)} = ANY(${keys})
          AND ${scopeOf(child, ctx)}
          ${relation.where ? sql`AND (${relation.where})` : sql``}
          ${countFilter(config, child, count)}
        GROUP BY 1
      `);
      const byParent = new Map(found.map((row) => [row.parent, row.count]));
      return { localKey, byParent };
    }

    // Keep the order of the fields and the first error even when a later
    // count finishes first.
    const results = canReadCountsTogether(counts.length)
      ? await Promise.allSettled(counts.map(read))
      : undefined;

    for (const [index, count] of counts.entries()) {
      const result = results?.[index];
      if (result?.status === 'rejected') {
        throw result.reason;
      }
      const { localKey, byParent } = result ? result.value : await read(count);

      for (const row of rows) {
        row._count = {
          ...(row._count as AnyRecord | undefined),
          [count.relation]: byParent.get(row[localKey]) ?? 0,
        };
      }
    }
  }

  async function byIds(ctx: Context, ids: string[], plan: Plan) {
    const config = configOf(plan.source);
    const valid = ids.filter((id) => typeof id === 'string' && config.isId(id));
    if (valid.length === 0) {
      return [];
    }
    const rows = await postgres.all<AnyRecord>(sql`
      SELECT ${selectList(config, fieldsToRead(config, plan.root))}
      FROM ${config.table} t
      WHERE ${column(config, 'id')} = ANY(${valid}) AND ${scopeOf(config, ctx)}
    `);
    return hydrate(ctx, config, plan.root, rows);
  }

  async function connection({
    ctx,
    cursor,
    direction,
    plan,
    take,
    extra,
  }: {
    ctx: Context;
    cursor?: string;
    direction: 'forward' | 'backward';
    plan: Plan;
    take: number;
    extra?: PostgresConnectionExtra;
  }) {
    const config = configOf(plan.source);
    const orderBy = plan.root.orderBy;
    const filters = [scopeOf(config, ctx)];
    if (cursor !== undefined) {
      filters.push(
        keyset(
          config,
          orderBy,
          await cursorRow(ctx, config, orderBy, cursor),
          direction,
        ),
      );
    }
    if (extra?.where) {
      filters.push(sql`(${extra.where})`);
    }
    const rows = await postgres.all<AnyRecord>(sql`
      SELECT ${selectList(config, fieldsToRead(config, plan.root))}
      FROM ${config.table} t
      WHERE ${joinStatements(filters, ' AND ')}
      ORDER BY ${orderList(config, orderBy, direction === 'backward')}
      LIMIT ${take}
    `);
    // fate wants them in the order of the list, also when paging backward
    if (direction === 'backward') {
      rows.reverse();
    }
    return hydrate(ctx, config, plan.root, rows);
  }

  const mapped = async <T>(read: () => Promise<T>) => {
    try {
      return await read();
    } catch (error) {
      throw mapError(error);
    }
  };

  const registry: SourceRegistry<Context> = new Map(
    sources.map((source) => [
      source as SourceDefinition<AnyRecord, unknown>,
      {
        byIds: ({ ctx, ids, plan }) => mapped(() => byIds(ctx, ids, plan)),
        byId: ({ ctx, id, plan }) =>
          mapped(async () => (await byIds(ctx, [id], plan))[0] ?? null),
        connection: (options) => mapped(() => connection(options)),
      },
    ]),
  );

  return { getSource, registry };
}

export type PostgresSources<Context> = ReturnType<
  typeof createPostgresSources<Context>
>;
