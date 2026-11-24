import { Alert } from '@devmoods/ui';
import { Link, useLocation } from 'react-router';

import { useIsExpired } from '../session.js';

/** The app goes on working. Nothing is sent before the user logs in again. */
export function LoginBanner() {
  const isExpired = useIsExpired();
  const { pathname } = useLocation();
  if (!isExpired) {
    return null;
  }
  return (
    <Alert intent="warning" title="You are logged out">
      Your changes are kept on this device.{' '}
      <Link to={`/login?${new URLSearchParams({ next: pathname })}`}>
        Log in to send them
      </Link>
    </Alert>
  );
}
