import {
  ResponsiveSidebarAppHeader,
  ResponsiveSidebarAppLayout,
  ResponsiveSidebarAppSidebarMenuItem,
} from '@devmoods/ui';
import { NavLink, Outlet } from 'react-router';

import { useDatabase } from './queries.js';
import { StoreProvider, useTableConfig } from './state.js';

function Sidebar() {
  const { data: database } = useDatabase();
  const tableConfig = useTableConfig();
  return (
    <div className="sidebar-menu">
      <ul>
        {(database.tableIds || []).map((tableId) => (
          <li key={tableId}>
            <ResponsiveSidebarAppSidebarMenuItem
              as={NavLink}
              to={encodeURIComponent(tableId)}
            >
              {tableConfig[tableId]?.displayName || tableId}
            </ResponsiveSidebarAppSidebarMenuItem>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function App() {
  const { data: database } = useDatabase();
  return (
    <StoreProvider database={database}>
      <ResponsiveSidebarAppLayout
        headerHeight="64px"
        header={
          <ResponsiveSidebarAppHeader
            style={{
              ['--header-color' as string]: 'var(--colors-white)',
              ['--header-background' as string]: '#2a2f3b',
              color: 'var(--colors-white)',
            }}
            logo={
              <span className="logo">
                {document
                  .querySelector('meta[name="x-title"]')
                  ?.getAttribute('content')}
              </span>
            }
          >
            {null}
          </ResponsiveSidebarAppHeader>
        }
        sidebar={<Sidebar />}
      >
        <Outlet />
      </ResponsiveSidebarAppLayout>
    </StoreProvider>
  );
}
