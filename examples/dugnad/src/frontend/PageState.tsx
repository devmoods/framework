import {
  Button,
  CircularProgress,
  Loader,
  LoadError,
  Stack,
} from '@devmoods/ui';

import { errorMessage, isLoggedOut } from './errors.js';

export function Spinner() {
  return (
    <Stack alignItems="center" padding="xl">
      <Loader delay={300}>
        <CircularProgress />
      </Loader>
    </Stack>
  );
}

/** What a page shows when it fails to load. */
export function ErrorView({
  error,
  retry,
  isRetrying,
}: {
  error: unknown;
  retry?: () => void;
  isRetrying?: boolean;
}) {
  const mustLogIn = isLoggedOut(error);

  return (
    <LoadError
      titleAs="h1"
      title="Could not load the page"
      description={errorMessage(error)}
      onRetry={mustLogIn ? undefined : retry}
      isPending={isRetrying}
      actions={
        mustLogIn && (
          // The page asks who is logged in again, and shows the login
          <Button onClick={() => window.location.reload()}>Log in</Button>
        )
      }
    />
  );
}
