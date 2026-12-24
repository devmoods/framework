export type UnknownTableRow = Record<string, unknown>;
export type AnyTableRow = Record<string, any>;

export interface TableColumnMetadata {
  type: string;
  displayType: string;
  /** For a domain, the type under it. */
  dbType: string;
  isArray: boolean;
  /** If '' is a value of the column or its items. If not, '' is NULL. */
  allowsEmptyText: boolean;
  hasDefault: boolean;
  isGenerated: boolean;
  isIdentity: boolean;
  nullable: boolean;
  foreignKeys: { table: string; tableId: string; column: string }[];
}

export interface TableSchema {
  type: 'object';
  properties: Record<string, { default?: unknown; [keyword: string]: unknown }>;
  required: string[];
}

export interface TableDefinition {
  tableId: string;
  schemaName: string;
  tableName: string;
  primaryKey: string | null;
  belongsTo: {
    foreignKey: string;
    belongsToTable: string;
    belongsToTableId: string;
    includeColumnNames: string[];
  }[];
  schema: TableSchema;
  columnNames: string[];
  relatedColumnNames: string[];
  columnMetadata: Record<string, TableColumnMetadata>;
}

export interface GetTablesApiResponse {
  tables: TableDefinition[];
  rowCounts: Record<string, number>;
  /** Keys in rowCounts that hold the planner's estimate, not a count. */
  estimatedRowCounts: string[];
  /** The names of the actions that the app adds, by table. */
  rowActions: Record<string, string[]>;
  databaseName: string;
}

/** A count that stops at a limit. */
export interface LimitedCount {
  count: number;
  /** If there are more rows than `count`. */
  isLimited: boolean;
}

/** A column in another table that points to the row. */
export interface RowReference {
  tableId: string;
  column: string;
  /** The value in `column` of the rows that point to the row. */
  value: string;
  /** What a delete of the row does with the rows that point to it. */
  onDelete: 'stop' | 'delete' | 'set-null' | 'set-default';
  /** `null` when a count would read all of a big table. */
  rows: LimitedCount | null;
}

/** A shorter search text in the row list gives all rows. */
export const MIN_SEARCH_LENGTH = 3;

/** The most rows the foreign key picker gets for a search. */
export const SUGGESTION_LIMIT = 50;

export const displayTypes = [
  'number',
  'string',
  'datetime',
  'date',
  'format-string',
  'yes-no',
  'boolean',
  'json',
  'duration',
] as const;

export type DisplayType = (typeof displayTypes)[number];
