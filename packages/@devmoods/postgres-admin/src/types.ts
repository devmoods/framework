export type UnknownTableRow = Record<string, unknown>;
export type AnyTableRow = Record<string, any>;

export interface TableColumnMetadata {
  type: string;
  displayType: string;
  dbType: string;
  foreignKeys: { table: string; column: string }[];
}

export interface TableDefinition {
  tableName: string;
  primaryKey: string | null;
  belongsTo: {
    foreignKey: string;
    belongsToTable: string;
    includeColumnNames: string[];
  }[];
  schema: object;
  columnNames: string[];
  relatedColumnNames: string[];
  columnMetadata: Record<string, TableColumnMetadata>;
}

export interface GetTablesApiResponse {
  tables: TableDefinition[];
  rowCounts: Record<string, number>;
  databaseName: string;
}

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
