import { Alert } from '@devmoods/ui';
import { useRouteError } from 'react-router';

import { getErrorText } from './errorText.js';

export function ErrorPage() {
  const error = useRouteError();
  return (
    <Alert title="Error" intent="error">
      {getErrorText(error)}
    </Alert>
  );
}
