import { useQuery } from '@devmoods/ui';
import { createContext, use, useMemo, type ReactNode } from 'react';

import { api, csrfFetch, getStatus, preloadCsrfToken } from './api.js';

import { type User } from '../api/users.js';

interface Session {
  user: User;
  refresh: () => void;
  logOut: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

/** The logged in user. Only inside `RequireSession`. */
export function useSession() {
  const session = use(SessionContext);
  if (!session) {
    throw new Error('useSession() is only for pages that need a login');
  }
  return session;
}

/**
 * Who is logged in comes from express-extras (`/auth/me`), not from fate.
 * fate gives `null` for the viewer when nobody is, but the login itself is
 * plain REST.
 */
export function RequireSession({
  children,
  login,
  loading,
  failed,
}: {
  children: ReactNode;
  login: ReactNode;
  loading: ReactNode;
  failed: (retry: () => void, isRetrying: boolean) => ReactNode;
}) {
  const me = useQuery(async (signal) => {
    // Both the first fate POST and the login form need the token, so do not
    // wait for the answer about who it is.
    preloadCsrfToken();

    try {
      return await api<User>('GET', '/auth/me', undefined, signal);
    } catch (error) {
      if (getStatus(error) === 401) {
        return null;
      }
      throw error;
    }
  }, []);

  const user = me.data;
  const { refetch } = me;
  const session = useMemo<Session | null>(
    () =>
      user
        ? {
            user,
            refresh: refetch,
            async logOut() {
              await csrfFetch('/api/v1/auth/logout', { method: 'POST' });
              // Forget everything of the user: the fate cache is in memory
              window.location.assign('/');
            },
          }
        : null,
    [user, refetch],
  );

  // Unlike `error`, it stays while a new try runs, so the button does too
  if (me.lastError) {
    return failed(me.refetch, me.loading);
  }
  // `data` is null both before the answer and when nobody is logged in
  if (!user && me.loading) {
    return loading;
  }
  if (!session) {
    return login;
  }

  return <SessionContext value={session}>{children}</SessionContext>;
}
