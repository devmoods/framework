import {
  Alert,
  Button,
  Card,
  EmptyState,
  Grid,
  LoadError,
  Money,
  Stack,
  useMutation,
  useQuery,
  useToast,
} from '@devmoods/ui';
import { Link, useLoaderData, type LoaderFunctionArgs } from 'react-router';

import { MEMBER_DISCOUNT } from '../../shared/pricing.js';
import { useCurrentUser } from '../auth/AuthContext.js';
import { Seo } from '../components/Seo.js';
import { fetch, getErrorMessage, load } from '../fetch.js';
import { type Plan } from '../models.js';

export async function membershipLoader({ request }: LoaderFunctionArgs) {
  return { plans: await load<Plan[]>(request, '/membership/plans') };
}

export function MembershipPage() {
  const { plans } = useLoaderData<typeof membershipLoader>();
  const currentUser = useCurrentUser();
  const discount = `${MEMBER_DISCOUNT * 100} %`;

  return (
    <Stack spacing="l">
      <Seo
        title="Membership"
        description={`Members get ${discount} off every night at Varde.`}
      />
      <header>
        <h1>Become a member</h1>
        <p className="lead">
          Members get {discount} off every night, at every cabin. The money goes
          to wood, paint and new roofs.
        </p>
      </header>
      {currentUser?.isMember ? (
        <Alert intent="success" title="You are a member">
          The discount is taken off when you book.
        </Alert>
      ) : plans.length === 0 ? (
        <EmptyState
          title="Membership is closed"
          description="You can not join right now. Please come back later."
        />
      ) : (
        <Grid as="ul" className="plain-list">
          {plans.map((plan) => (
            <li key={plan.priceKey}>
              <Card
                titleAs="h2"
                title={plan.name}
                description={
                  <>
                    <strong>
                      <Money
                        value={plan.amount}
                        currency={plan.currency}
                        fractionDigits={0}
                      />
                    </strong>{' '}
                    a {plan.interval}
                  </>
                }
                actions={<JoinButton plan={plan} />}
              />
            </li>
          ))}
        </Grid>
      )}
    </Stack>
  );
}

function JoinButton({ plan }: { plan: Plan }) {
  const currentUser = useCurrentUser();
  const toast = useToast();
  const join = useMutation(async () => {
    try {
      const response = await fetch<{ url: string }>('/membership', {
        method: 'POST',
        body: JSON.stringify({ priceKey: plan.priceKey }),
      });
      window.location.href = response.jsonData!.url;
    } catch (error) {
      toast({
        title: 'Could not start the payment',
        description: getErrorMessage(error),
        intent: 'error',
      });
    }
  });

  if (!currentUser) {
    return (
      <Button as={Link} to="/auth/login?next=/membership">
        Log in to join
      </Button>
    );
  }

  return (
    <Button
      isPending={join.isPending}
      onClick={() => void join.mutate(undefined)}
    >
      Join
    </Button>
  );
}

/** Where Stripe sends the user after the payment. */
export function WelcomePage() {
  const sync = useQuery(async (signal) => {
    await fetch('/membership/sync', { method: 'POST', signal });
    return true;
  }, []);

  return (
    <Stack spacing="m">
      <Seo title="Welcome" noIndex />
      {sync.lastError ? (
        <LoadError
          titleAs="h1"
          title="We could not see the payment yet"
          description="It can take some minutes. You get an email from Stripe when it is done."
          onRetry={sync.refetch}
          isPending={sync.loading}
        />
      ) : sync.data ? (
        <>
          <h1>Welcome as a member</h1>
          <p>The discount is taken off from your next booking.</p>
          <Button as="a" href="/cabins">
            Find a cabin
          </Button>
        </>
      ) : (
        <p role="status">Checking the payment…</p>
      )}
    </Stack>
  );
}
