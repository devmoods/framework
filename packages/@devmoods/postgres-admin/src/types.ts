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
  databaseName: string;
}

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
