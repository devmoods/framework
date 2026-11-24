import { Button, EmptyState } from '@devmoods/ui';
import { isRouteErrorResponse, Link, useRouteError } from 'react-router';

import { Layout } from '../components/Layout.js';
import { Seo } from '../components/Seo.js';

function NotFound() {
  return (
    <>
      <Seo title="Page not found" noIndex />
      <EmptyState
        title="You have lost the trail"
        description="There is no page here. Follow the cairns back."
        actions={
          <Button as={Link} to="/cabins">
            See all cabins
          </Button>
        }
      />
    </>
  );
}

function UnexpectedError() {
  return (
    <>
      <Seo title="Something went wrong" noIndex />
      <EmptyState
        title="Something went wrong"
        description="We could not show this page. Please try again."
        actions={
          <Button as="a" href="">
            Try again
          </Button>
        }
      />
    </>
  );
}

export function ErrorPage() {
  const error = useRouteError();
  const isNotFound = isRouteErrorResponse(error) && error.status === 404;
  return <Layout>{isNotFound ? <NotFound /> : <UnexpectedError />}</Layout>;
}
