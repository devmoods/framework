import { HttpError } from '@devmoods/fetch';
import { Badge, Button, DropdownMenu, useToast } from '@devmoods/ui';
import { NavLink, useLocation, useNavigate, useNavigation } from 'react-router';

import { Logo } from './Logo.js';

import { useCurrentUser } from '../auth/AuthContext.js';
import { fetch, getErrorMessage } from '../fetch.js';

export function SiteHeader() {
  const currentUser = useCurrentUser();
  const isNavigating = useNavigation().state !== 'idle';

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Logo />
        <nav className="site-nav" aria-label="Main">
          <NavLink to="/cabins">Cabins</NavLink>
          <NavLink to="/membership">Membership</NavLink>
          {currentUser ? <UserMenu /> : <LoginLink />}
        </nav>
      </div>
      <div className="site-progress" data-active={isNavigating} aria-hidden />
    </header>
  );
}

function LoginLink() {
  const { pathname, search } = useLocation();
  const next = pathname.startsWith('/auth') ? '/' : pathname + search;
  return (
    <NavLink to={`/auth/login?${new URLSearchParams({ next })}`}>
      Log in
    </NavLink>
  );
}

function UserMenu() {
  const currentUser = useCurrentUser()!;
  const navigate = useNavigate();
  const toast = useToast();

  const logOut = async () => {
    try {
      await fetch('/auth/logout', { method: 'POST' });
    } catch (error) {
      // 401: the session is already gone
      if (!(error instanceof HttpError && error.response.status === 401)) {
        toast({
          title: 'Could not log out',
          description: getErrorMessage(error),
          intent: 'error',
        });
        return;
      }
    }
    window.location.href = '/';
  };

  return (
    <>
      {currentUser.isMember && (
        <Badge pill uppercase={false} intent="success">
          Member
        </Badge>
      )}
      <DropdownMenu
        label={currentUser.name.split(' ')[0]}
        buttonProps={{ variant: 'text', size: 's' }}
        items={[
          { label: 'My stays', action: () => void navigate('/bookings') },
          ...(currentUser.isSuperuser
            ? [
                {
                  label: 'Admin',
                  action: () => {
                    window.location.href = '/superadmin';
                  },
                },
              ]
            : []),
          { label: null, separator: true },
          { label: 'Log out', action: () => void logOut() },
        ]}
      />
    </>
  );
}

export function SkipLink() {
  return (
    <Button as="a" href="#main" className="dmk-visually-hidden-focusable">
      Skip to content
    </Button>
  );
}
