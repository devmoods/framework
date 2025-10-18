import { createContext, useContext, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { devtools, persist } from 'zustand/middleware';

import { type Database } from './queries.js';

export interface TableConfig {
  displayName: string;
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
}

function createTableConfigStore(database: Database) {
  return createStore<
    TableConfigStore,
    [['zustand/devtools', never], ['zustand/persist', TableConfigStore]]
  >(
    devtools(
      persist(
        (set) => ({
          config: Object.fromEntries(
            Object.values(database.tables).map((table) => [
              table.tableName,
              {
                ...defaultConfig,
                displayName: table.tableName,
                columns: Object.fromEntries(
                  table.columnNames
                    .concat(table.relatedColumnNames)
                    .map((column) => [
                      column,
                      {
                        displayName: column,
                        displayType:
                          table.columnMetadata[column]?.displayType ?? 'string',
                        valueTemplate: undefined,
                        visible: true,
                      },
                    ]),
                ),
              },
            ]),
          ),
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
        }),
        { name: `tableConfig:${database.databaseName}` },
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
