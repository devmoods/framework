import { getSafeNext } from '@devmoods/express-extras/client';
import { createContext, use, useEffect, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';

type User = NonNullable<Window['store']['user']>;

const AuthContext = createContext<User | undefined>(undefined);

export function AuthProvider({
  currentUser,
  children,
}: {
  currentUser: User | undefined;
  children: ReactNode;
}) {
  return <AuthContext value={currentUser}>{children}</AuthContext>;
}

export function useCurrentUser() {
  return use(AuthContext);
}

/** Where to go after login. Always a page on this site. */
export function useNext() {
  const [searchParams] = useSearchParams();
  return getSafeNext(searchParams.get('next'));
}

/** Keeps `next` when going from one auth page to another. */
export function useAuthLink() {
  const next = useNext();
  return (to: string) =>
    next === '/' ? to : `${to}?next=${encodeURIComponent(next)}`;
}

/**
 * A full page load, since `next` can be a page that is not in the routes, like
 * `/superadmin`.
 */
function GoTo({ url }: { url: string }) {
  useEffect(() => {
    window.location.replace(url);
  }, [url]);

  return null;
}

export function SignedOut({ children }: { children: ReactNode }) {
  const currentUser = useCurrentUser();
  const next = useNext();
  return currentUser ? <GoTo url={next} /> : children;
}
