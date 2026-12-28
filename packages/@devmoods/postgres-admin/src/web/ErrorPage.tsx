import { LoadError } from '@devmoods/ui';
import { useRouteError } from 'react-router';

import { getErrorText, isBadRequest } from './errorText.js';

export function ErrorPage() {
  const error = useRouteError();

  return (
    <LoadError
      titleAs="h1"
      title="Could not show the page"
      description={getErrorText(error)}
      // A reload also clears the failed request from the query cache.
      onRetry={isBadRequest(error) ? undefined : () => window.location.reload()}
    />
  );
}
