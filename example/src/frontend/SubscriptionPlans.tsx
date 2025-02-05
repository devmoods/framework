import { Button, Panel, Stack, useMutation, useToast } from '@devmoods/ui';
import { type ReactNode } from 'react';

import { useCurrentUser } from './Auth.js';
import { fetch } from './fetch.js';

export function SubscriptionBanner() {
  const currentUser = useCurrentUser();

  if (currentUser?.isPremium) {
    return null;
  }

  return <PricingTable />;
}

function PricingTable() {
  return (
    <Panel elevation="2">
      <Stack horizontal>
        <SubscribeButton plan="standard_monthly">Monthly</SubscribeButton>
        <SubscribeButton plan="standard_yearly">Yearly</SubscribeButton>
      </Stack>
    </Panel>
  );
}

function SubscribeButton({
  children,
  plan = 'standard_monthly',
}: {
  children: ReactNode;
  plan?: string;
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

  return <Button onClick={mutation.mutate}>{children}</Button>;
}
