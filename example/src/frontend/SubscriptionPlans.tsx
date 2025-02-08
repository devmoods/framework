import { Button, Panel, Stack, useMutation, useToast } from '@devmoods/ui';
import { type ReactNode } from 'react';

import { useCurrentUser } from './Auth.js';
import { fetch } from './fetch.js';
import { type SubscriptionPlan } from '../types/api.js';

export function SubscriptionBanner({ plans }: { plans: SubscriptionPlan[] }) {
  const currentUser = useCurrentUser();

  if (currentUser?.subscriptionPlan) {
    return null;
  }

  return <PricingTable plans={plans} />;
}

function PricingTable({ plans }: { plans: SubscriptionPlan[] }) {
  return (
    <Stack horizontal>
      {plans.map((plan) => (
        <Panel key={plan.id} elevation="1">
          <Stack>
            <h2 className="dmk-text-title2">{plan.name}</h2>
            <Stack horizontal>
              {plan.prices.map((price, i) => (
                <SubscribeButton
                  key={price.id}
                  plan={price.id}
                  primary={i === 0}
                >
                  {price.value} {price.currency}
                </SubscribeButton>
              ))}
            </Stack>
          </Stack>
        </Panel>
      ))}
    </Stack>
  );
}

function SubscribeButton({
  children,
  plan = 'standard_monthly',
  primary = false,
}: {
  children: ReactNode;
  plan?: string;
  primary?: boolean;
}) {
  const toast = useToast();
  const mutation = useMutation(async () => {
    try {
      const response = await fetch<{ url: string }>('/subscriptions', {
        method: 'POST',
        body: JSON.stringify({ plan }),
      });

      const { url } = response.jsonData!;
      window.location.href = url;
    } catch (error: any) {
      toast({
        title: 'Error subscribing',
        description: error.message,
        intent: 'error',
      });
    }
  });

  return (
    <Button
      onClick={mutation.mutate}
      size="m"
      variant={primary ? 'contained' : 'outlined'}
    >
      {children}
    </Button>
  );
}
