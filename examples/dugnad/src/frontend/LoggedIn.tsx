import {
  DarkModeSwitch,
  DropdownMenu,
  ErrorBoundary,
  type ErrorBoundaryFallbackProps,
  ResponsiveSidebarAppHeader,
  ResponsiveSidebarAppLayout,
  ResponsiveSidebarAppSidebarMenuItem,
  ResponsiveSidebarAppSidebarSection,
} from '@devmoods/ui';
import { Suspense, useState, type ReactNode } from 'react';
import { FateClient, useFateClient } from 'react-fate';
import { NavLink, Outlet, useLocation } from 'react-router';

import { createClient } from './fate.js';
import { MyTasksPage } from './pages/MyTasksPage.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { TaskPage } from './pages/TaskPage.js';
import { ErrorView, Spinner } from './PageState.js';
import { useSession } from './session.js';

const pages = { MyTasksPage, ProjectPage, ProjectsPage, TaskPage };
export type Pages = typeof pages;

function BoundaryFallback({
  error,
  resetErrorBoundary,
}: ErrorBoundaryFallbackProps) {
  const client = useFateClient();

  const retry = () => {
    // fate keeps the failed request, and would throw the same error again
    client.clearFailedReads();
    resetErrorBoundary();
  };

  return <ErrorView error={error} retry={retry} />;
}

/**
 * A page throws when its data fails to load, and fate can suspend for data
 * that is stale. So every page is in a Suspense and an ErrorBoundary. A new
 * page starts with a new boundary.
 */
function Boundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary key={pathname} FallbackComponent={BoundaryFallback}>
      <Suspense fallback={<Spinner />}>{children}</Suspense>
    </ErrorBoundary>
  );
}

function Shell() {
  const { user, logOut } = useSession();
  return (
    <ResponsiveSidebarAppLayout
      // One row on every screen. On phones it has room for the menu button.
      headerHeight={['76px', '64px', '64px']}
      header={
        <ResponsiveSidebarAppHeader
          logo={<strong>Dugnad</strong>}
          actions={
            <>
              <DarkModeSwitch />
              <DropdownMenu
                label={user.name}
                buttonProps={{ variant: 'text' }}
                items={[{ label: 'Log out', action: () => void logOut() }]}
              />
            </>
          }
        />
      }
      sidebar={
        <ResponsiveSidebarAppSidebarSection title="Dugnad">
          <ResponsiveSidebarAppSidebarMenuItem as={NavLink} to="/" end>
            Projects
          </ResponsiveSidebarAppSidebarMenuItem>
          <ResponsiveSidebarAppSidebarMenuItem as={NavLink} to="/me">
            My tasks
          </ResponsiveSidebarAppSidebarMenuItem>
        </ResponsiveSidebarAppSidebarSection>
      }
    >
      <Boundary>
        <Outlet context={pages} />
      </Boundary>
    </ResponsiveSidebarAppLayout>
  );
}

/** A new fate client per login, so one user never sees the cache of another. */
export function LoggedIn() {
  const { user } = useSession();
  const [client] = useState(createClient);
  return (
    <FateClient key={user.id} client={client}>
      <Shell />
    </FateClient>
  );
}
