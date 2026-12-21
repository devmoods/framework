import { createContext, useContext, useEffect, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { devtools, persist } from 'zustand/middleware';

import { type Database } from './queries.js';

import { type TableDefinition } from '../types.js';

export interface TableConfig {
  displayName: string;
  recordLabel: string;
  columns: Record<
    string,
    {
      displayName: string;
      displayType: string;
      valueTemplate?: string;
      visible: boolean;
    }
  >;
  sortBy: string[];
  page: number;
  limit: number;
  search: string;
}

export const defaultConfig: TableConfig = {
  displayName: '',
  recordLabel: '',
  columns: {},
  sortBy: [],
  page: 1,
  limit: 10,
  search: '',
};

export type AllTablesConfig = Record<string, TableConfig>;

interface TableConfigStore {
  config: AllTablesConfig;
  setConfig: (tableId: string, config: Partial<TableConfig>) => void;
  syncDatabase: (database: Database) => void;
}

function createTableConfig(
  table: TableDefinition,
  existing?: TableConfig,
): TableConfig {
  const columns = Object.fromEntries(
    table.columnNames.concat(table.relatedColumnNames).map((column) => [
      column,
      {
        displayName: column,
        displayType: table.columnMetadata[column]?.displayType ?? 'string',
        valueTemplate: undefined,
        visible: true,
        ...existing?.columns[column],
      },
    ]),
  );

  return {
    ...defaultConfig,
    displayName: table.tableName,
    recordLabel: table.primaryKey
      ? `{{ ${table.primaryKey} }}`
      : table.tableName,
    ...existing,
    columns,
  };
}

function createDatabaseConfig(
  database: Database,
  existing: AllTablesConfig = {},
): AllTablesConfig {
  const tables = Object.values(database.tables);
  const tableNameCounts: Record<string, number> = {};

  for (const table of tables) {
    tableNameCounts[table.tableName] =
      (tableNameCounts[table.tableName] ?? 0) + 1;
  }
  return Object.fromEntries(
    tables.map((table) => [
      table.tableId,
      createTableConfig(
        table,
        existing[table.tableId] ??
          (table.schemaName === 'public' ||
          tableNameCounts[table.tableName] === 1
            ? existing[table.tableName]
            : undefined),
      ),
    ]),
  );
}

function createTableConfigStore(database: Database) {
  return createStore<
    TableConfigStore,
    [['zustand/devtools', never], ['zustand/persist', TableConfigStore]]
  >(
    devtools(
      persist(
        (set) => ({
          config: createDatabaseConfig(database),
          setConfig: (tableId: string, config: Partial<TableConfig>) => {
            set((state) => ({
              config: {
                ...state.config,
                [tableId]: {
                  ...defaultConfig,
                  ...state.config[tableId],
                  ...config,
                },
              },
            }));
          },
          syncDatabase: (nextDatabase) => {
            set((state) => ({
              config: createDatabaseConfig(nextDatabase, state.config),
            }));
          },
        }),
        {
          name: `tableConfig:${database.databaseName}`,
          merge: (persisted, current) => ({
            ...current,
            config: createDatabaseConfig(
              database,
              (persisted as Partial<TableConfigStore>)?.config,
            ),
          }),
        },
      ),
    ),
  );
}

type Store = ReturnType<typeof createTableConfigStore>;

export const StoreContext = createContext<Store | null>(null);

export function StoreProvider({
  children,
  database,
}: {
  children: React.ReactNode;
  database: Database;
}) {
  const [store] = useState(() => createTableConfigStore(database));
  useEffect(() => {
    store.getState().syncDatabase(database);
  }, [database, store]);
  return (
    <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
  );
}

export const useStoreContext = () => {
  const context = useContext(StoreContext);
  if (context == null) {
    throw new Error('useTableConfig must be used within a StoreProvider');
  }
  return context;
};

export const useTableConfig = () => {
  const context = useStoreContext();
  return useStore(context, (state) => state.config);
};

export const useSetTableConfig = () => {
  const context = useStoreContext();
  return useStore(context, (state) => state.setConfig);
};
