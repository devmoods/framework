import { getSafeNext } from '@devmoods/express-extras/client';
import { createContext, use, type ReactNode } from 'react';
import { Navigate, useSearchParams } from 'react-router';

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

export function SignedOut({ children }: { children: ReactNode }) {
  const currentUser = useCurrentUser();
  const next = useNext();
  return currentUser ? <Navigate to={next} replace /> : children;
}
