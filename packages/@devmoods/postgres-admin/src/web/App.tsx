import {
  DarkModeSwitch,
  ResponsiveSidebarAppHeader,
  ResponsiveSidebarAppLayout,
  ResponsiveSidebarAppSidebarMenuItem,
  ResponsiveSidebarAppSidebarSection,
} from '@devmoods/ui';
import { Link, NavLink, Outlet } from 'react-router';

import { useDatabase } from './queries.js';
import { StoreProvider, useTableDisplayNames } from './state.js';

function Sidebar() {
  const { data: database } = useDatabase();
  const tableIds = database.tableIds || [];
  const displayNames = useTableDisplayNames(tableIds);

  return (
    <ResponsiveSidebarAppSidebarSection title="Tables" defaultOpen>
      {tableIds.map((tableId, index) => (
        <ResponsiveSidebarAppSidebarMenuItem
          key={tableId}
          as={NavLink}
          to={encodeURIComponent(tableId)}
        >
          {displayNames[index]}
        </ResponsiveSidebarAppSidebarMenuItem>
      ))}
    </ResponsiveSidebarAppSidebarSection>
  );
}

export function App() {
  const { data: database } = useDatabase();
  const title =
    document.querySelector('meta[name="x-title"]')?.getAttribute('content') ||
    database.databaseName ||
    'Postgres Admin';

  return (
    <StoreProvider database={database}>
      <ResponsiveSidebarAppLayout
        headerHeight="56px"
        style={{
          ['--header-background' as string]: 'var(--colors-base)',
          ['--header-color' as string]: 'var(--colors-base-text)',
          ['--sidebar-width' as string]: '260px',
        }}
        header={
          <ResponsiveSidebarAppHeader
            logo={
              <Link to="/" className="logo">
                {title}
              </Link>
            }
            actions={<DarkModeSwitch />}
          />
        }
        sidebar={<Sidebar />}
      >
        <Outlet />
      </ResponsiveSidebarAppLayout>
    </StoreProvider>
  );
}
