import {
  joinStatements,
  sql,
  type Postgres,
  type SqlStatement,
} from '@devmoods/postgres';
import {
  FateRequestError,
  type SourceDefinition,
  type SourceOrder,
  type SourcePlan,
  type SourcePlanNode,
  type SourceRegistry,
} from '@nkzw/fate/server';

/**
 * A fate source adapter for `@devmoods/postgres`.
 *
 * fate has adapters for Prisma and Drizzle only. The helpers they are built
 * with (`createSourceDefinitions`, `createSourceRegistry`, …) are not
 * exported, so this file makes the source definitions by hand: one per table,
 * with its relations.
 *
 * What it does:
 * - Reads the columns a request selects, and no others. Memo fields read the
 *   columns in their `select`, and `count()` is a grouped count query.
 * - Loads relations with one query per relation and level, not one per row.
 *   A list relation with a page, from `first`, `last` or `maxPageSize`,
 *   reads one more row per parent than the page, with `JOIN LATERAL ... LIMIT`
 *   (or `LIMIT` for one parent).
 * - Lists, also nested ones, use keyset pagination on the list's `orderBy`.
 *   fate's cursor is the id of a row, so the row must still be there.
 * - `scope` is added to every read of a table, also nested ones and the ones
 *   fate makes for live views. That is the access control.
 */

type AnyRecord = Record<string, unknown>;
type DataView = SourceDefinition['view'];

export interface ManyRelation {
  kind: 'many';
  /** The field on the child that points to the parent, like `taskId`. */
  foreignKey: string;
  /** The field on the parent it points to. Defaults to `id`. */
  localKey?: string;
  orderBy: SourceOrder;
  /** Only the rows that match. The child table is `t`. */
  where?: SqlStatement;
}

export interface OneRelation {
  kind: 'one';
  /** The field on the parent, like `assigneeId`. */
  localKey: string;
  /** The field on the child it points to. Defaults to `id`. */
  foreignKey?: string;
}

export interface TableConfig<Context> {
  view: DataView;
  table: string;
  /** Field name to column, for every field that is a column. */
  columns: Record<string, string>;
  relations?: Record<string, ManyRelation | OneRelation>;
  /**
   * The rows the viewer may read. The table is `t`. Required, so a new table
   * is not readable by everybody by mistake. Use sql`true` for a table that
   * is.
   */
  scope: (ctx: Context) => SqlStatement;
}

type Source<Context> = SourceDefinition<AnyRecord, TableConfig<Context>>;

// The context is only passed through, so the plans are not typed with it
type Plan = SourcePlan<AnyRecord, any>;
type PlanNode = SourcePlanNode<any, unknown>;

interface CountSelection {
  kind: 'count';
  relation: string;
  where?: Record<string, unknown>;
}

const isCount = (value: unknown): value is CountSelection =>
  typeof value === 'object' &&
  value !== null &&
  (value as { kind?: unknown }).kind === 'count';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids that are not uuids match no row, and would make the cast fail. */
const uuids = (ids: readonly unknown[]) =>
  ids.filter((id): id is string => typeof id === 'string' && UUID.test(id));

export function createPostgresSourceAdapter<Context>({
  postgres,
  tables,
  mapError = (error) => error,
}: {
  postgres: Postgres;
  tables: TableConfig<Context>[];
  /**
   * fate hides errors from reads ("Internal server error.") and does not log
   * them. Log them here, or turn them into a `FateRequestError`.
   */
  mapError?: (error: unknown) => unknown;
}) {
  const sources = tables.map((config): Source<Context> => ({
    adapter: config,
    id: 'id',
    // The cursors of nested lists are in the SQL, see `loadRelation`
    nestedCursorApplied: true,
    view: config.view,
  }));
  const byFields = new Map<unknown, Source<Context>>(
    sources.map((source) => [source.view.fields, source]),
  );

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
    const relations: NonNullable<SourceDefinition['relations']> = {};

    for (const [field, relation] of Object.entries(config.relations ?? {})) {
      const fieldView = config.view.fields[field] as DataView | undefined;
      if (!fieldView || typeof fieldView !== 'object') {
        throw new Error(`${config.view.typeName}.${field} is not a data view`);
      }
      const target = getSource(fieldView);
      relations[field] =
        relation.kind === 'one'
          ? {
              kind: 'one',
              localKey: relation.localKey,
              foreignKey: relation.foreignKey ?? 'id',
              source: target,
            }
          : {
              kind: 'many',
              localKey: relation.localKey ?? 'id',
              foreignKey: relation.foreignKey,
              orderBy: relation.orderBy,
              source: target,
            };
    }
    source.relations = relations as Source<Context>['relations'];
  }

  const configOf = (source: SourceDefinition<AnyRecord, unknown>) =>
    (source as Source<Context>).adapter!;

  function column(config: TableConfig<Context>, field: string) {
    const name = config.columns[field];
    if (!name) {
      throw new Error(`${config.view.typeName}.${field} is not a column`);
    }
    return sql`t.${sql.identifier(name)}`;
  }

  /**
   * The fields to read for a node: selected columns, keys and memo inputs.
   * fate puts the columns that memos and `authorize.select` need in
   * `selectedFields` too.
   */
  function fieldsToRead(config: TableConfig<Context>, node: PlanNode) {
    const fields = new Set<string>(['id']);

    for (const field of node.selectedFields) {
      if (config.columns[field]) {
        fields.add(field);
      }
    }
    for (const field of node.relations.keys()) {
      const relation = config.relations?.[field];
      if (relation?.kind === 'one') {
        fields.add(relation.localKey);
      } else if (relation?.kind === 'many') {
        fields.add(relation.localKey ?? 'id');
      }
    }
    return [...fields];
  }

  function selectList(config: TableConfig<Context>, fields: string[]) {
    return joinStatements(
      fields.map(
        (field) => sql`${column(config, field)} AS ${sql.identifier(field)}`,
      ),
      ', ',
    );
  }

  function scopeOf(config: TableConfig<Context>, ctx: Context) {
    return sql`(${config.scope(ctx)})`;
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
    const [id] = uuids([cursor]);
    const row = id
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
          FROM ${sql.identifier(config.table)} t
          WHERE t.id = ${id} AND ${scopeOf(config, ctx)}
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
    // A transaction has one connection, and @devmoods/postgres throws on
    // queries at the same time in it. Tests run in a transaction too.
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
    const relation = config.relations?.[field];
    if (!relation) {
      return;
    }
    const child = configOf(node.source);
    const fields = fieldsToRead(child, node);

    if (relation.kind === 'one') {
      const foreignKey = relation.foreignKey ?? 'id';
      const keys = [
        ...new Set(rows.map((row) => row[relation.localKey]).filter(Boolean)),
      ];
      const found =
        keys.length === 0
          ? []
          : await postgres.all<AnyRecord>(sql`
              SELECT ${selectList(child, [...new Set([...fields, foreignKey])])}
              FROM ${sql.identifier(child.table)} t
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
    const select = selectList(child, [
      ...new Set([...fields, relation.foreignKey]),
    ]);
    // A cursor is for "show more" on one parent, like the tasks of a project
    const after = cursor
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
        SELECT ${select} FROM ${sql.identifier(child.table)} t
        WHERE ${column(child, relation.foreignKey)} = ANY(${keys})
          AND ${filters}
        ORDER BY ${orderList(child, orderBy)}
      `);
    } else if (keys.length === 1) {
      found = await postgres.all<AnyRecord>(sql`
        SELECT ${select} FROM ${sql.identifier(child.table)} t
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
            THEN ARRAY[(SELECT ${column(child, relation.foreignKey)} FROM ${sql.identifier(child.table)} t LIMIT 1)]
            ELSE ${keys}
          END
        ) AS __fate_parents(__key)
        JOIN LATERAL (
          SELECT ${select} FROM ${sql.identifier(child.table)} t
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
      byParent.set(parent, [...(byParent.get(parent) ?? []), row]);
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

    for (const count of counts) {
      const relation = config.relations?.[count.relation];
      if (!relation || relation.kind !== 'many') {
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
      const filters = Object.entries(count.where ?? {}).map(
        ([field, value]) => sql`${column(child, field)} = ${value as string}`,
      );
      const found = await postgres.all<{ parent: unknown; count: number }>(sql`
        SELECT ${column(child, relation.foreignKey)} AS parent, count(*)::int AS count
        FROM ${sql.identifier(child.table)} t
        WHERE ${column(child, relation.foreignKey)} = ANY(${keys})
          AND ${scopeOf(child, ctx)}
          ${relation.where ? sql`AND (${relation.where})` : sql``}
          ${filters.length > 0 ? sql`AND ${joinStatements(filters, ' AND ')}` : sql``}
        GROUP BY 1
      `);
      const byParent = new Map(found.map((row) => [row.parent, row.count]));

      for (const row of rows) {
        const current = (row._count as AnyRecord | undefined) ?? {};
        row._count = {
          ...current,
          [count.relation]: byParent.get(row[localKey]) ?? 0,
        };
      }
    }
  }

  async function byIds(ctx: Context, ids: string[], plan: Plan) {
    const config = configOf(plan.source);
    if (uuids(ids).length === 0) {
      return [];
    }
    const rows = await postgres.all<AnyRecord>(sql`
      SELECT ${selectList(config, fieldsToRead(config, plan.root))}
      FROM ${sql.identifier(config.table)} t
      WHERE t.id = ANY(${uuids(ids)}::uuid[]) AND ${scopeOf(config, ctx)}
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
    extra?: unknown;
  }) {
    const config = configOf(plan.source);
    const orderBy = plan.root.orderBy;
    const filters = [scopeOf(config, ctx)];
    if (cursor) {
      filters.push(
        keyset(
          config,
          orderBy,
          await cursorRow(ctx, config, orderBy, cursor),
          direction,
        ),
      );
    }
    if (extra && typeof extra === 'object' && 'where' in extra) {
      filters.push(sql`(${(extra as { where: SqlStatement }).where})`);
    }
    const rows = await postgres.all<AnyRecord>(sql`
      SELECT ${selectList(config, fieldsToRead(config, plan.root))}
      FROM ${sql.identifier(config.table)} t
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
