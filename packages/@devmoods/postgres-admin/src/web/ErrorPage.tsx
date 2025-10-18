import { Alert } from '@devmoods/ui';
import { useRouteError } from 'react-router';

export function ErrorPage() {
  const error = useRouteError() as any;
  return (
    <Alert title="Error" intent="error">
      {error.message}
    </Alert>
  );
}
