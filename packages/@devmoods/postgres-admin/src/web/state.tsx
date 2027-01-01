import { createContext, useContext, useEffect, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import { useShallow } from 'zustand/react/shallow';

import { getDefaultRecordLabel } from './labels.js';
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

const storageKey = (databaseName: string) => `tableConfig:${databaseName}`;

/** The settings of a table saved in the browser, as they are. */
export function readSavedTableConfig(
  databaseName: string,
  tableId: string,
): TableConfig {
  let saved: Partial<TableConfig> | undefined;

  try {
    const item = localStorage.getItem(storageKey(databaseName));
    saved = JSON.parse(item ?? 'null')?.state?.config?.[tableId];
  } catch {
    // No storage, or not JSON: as if nothing is saved.
  }

  return { ...defaultConfig, ...saved };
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
    recordLabel: getDefaultRecordLabel(table),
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

/**
 * Before version 1 the default label was the primary key, and it was saved for
 * every table. So it is replaced once, and a label the user wrote is kept.
 */
function replaceOldDefaultLabels(
  database: Database,
  config: AllTablesConfig,
): AllTablesConfig {
  return Object.fromEntries(
    Object.entries(createDatabaseConfig(database, config)).map(
      ([tableId, tableConfig]) => {
        const table = database.tables[tableId];
        const oldDefault = table.primaryKey
          ? `{{ ${table.primaryKey} }}`
          : table.tableName;

        return [
          tableId,
          tableConfig.recordLabel === oldDefault
            ? { ...tableConfig, recordLabel: getDefaultRecordLabel(table) }
            : tableConfig,
        ];
      },
    ),
  );
}

export function createTableConfigStore(database: Database) {
  let tables = database.tables;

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
            set((state) => {
              // On mount and on row count changes, keep the column settings
              // so the rows can skip rendering. Persist still saves them.
              if (nextDatabase.tables === tables) {
                return state;
              }

              const config = createDatabaseConfig(nextDatabase, state.config);
              tables = nextDatabase.tables;
              return { config };
            });
          },
        }),
        {
          name: storageKey(database.databaseName),
          version: 1,
          migrate: (persisted) => {
            const state = persisted as TableConfigStore;
            return {
              ...state,
              config: replaceOldDefaultLabels(database, state.config),
            };
          },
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

export const useTableDisplayNames = (tableIds: string[]) => {
  const context = useStoreContext();
  return useStore(
    context,
    useShallow((state) =>
      tableIds.map((id) => state.config[id]?.displayName || id),
    ),
  );
};

export const useSetTableConfig = () => {
  const context = useStoreContext();
  return useStore(context, (state) => state.setConfig);
};
