import {
  Badge,
  Button,
  Panel,
  Radio,
  RadioGroup,
  Stack,
  useMutation,
  useToast,
} from '@devmoods/ui';
import { type ReactNode, useState } from 'react';

import { useCurrentUser } from './Auth.js';
import { fetch } from './fetch.js';
import { type PaymentInterval, type SubscriptionPlan } from './models.js';

import { type PostSubscriptionsResponse } from '../types/api-gen/types.gen.js';

export function SubscriptionBanner({ plans }: { plans: SubscriptionPlan[] }) {
  const currentUser = useCurrentUser();

  if (currentUser?.subscriptionPlan) {
    return null;
  }

  return <PricingTable plans={plans} />;
}

function PricingTable({ plans }: { plans: SubscriptionPlan[] }) {
  const availableIntervals = new Set(
    plans.flatMap((plan) => plan.prices.map((price) => price.paymentInterval)),
  );
  const [paymentInterval, setPaymentInterval] = useState<PaymentInterval>(
    availableIntervals.has('month') ? 'month' : 'year',
  );
  const visiblePlans = plans
    .map((plan) => ({
      plan,
      prices: plan.prices.filter(
        (price) => price.paymentInterval === paymentInterval,
      ),
    }))
    .filter(({ prices }) => prices.length > 0);

  if (availableIntervals.size === 0) {
    return null;
  }

  return (
    <Stack
      as="section"
      className="plans-section"
      spacing="l"
      aria-labelledby="plans-heading"
    >
      <div className="docs-section-heading">
        <h2 id="plans-heading">Plans</h2>
        {availableIntervals.size > 1 && (
          <RadioGroup
            as={Stack}
            horizontal
            variant="toggleGroup"
            value={paymentInterval}
            onChange={(event) =>
              setPaymentInterval(event.target.value as PaymentInterval)
            }
          >
            <Radio value="month">Monthly</Radio>
            <Radio value="year">Yearly</Radio>
          </RadioGroup>
        )}
      </div>
      <div className="plan-grid">
        {visiblePlans.map(({ plan, prices }) => (
          <Panel key={plan.providerId} padding="l" elevation="0">
            <Stack spacing="m">
              {plan.isRecommended && <Badge pill>Recommended</Badge>}
              <h3>{plan.name}</h3>
              {prices.map((price) => (
                <Stack key={price.priceKey} spacing="m">
                  <p className="plan-price">
                    <strong>
                      {price.value.toLocaleString()} {price.currency}
                    </strong>
                    <span> / {paymentInterval}</span>
                  </p>
                  <SubscribeButton priceKey={price.priceKey}>
                    Choose {plan.name}
                  </SubscribeButton>
                </Stack>
              ))}
            </Stack>
          </Panel>
        ))}
      </div>
    </Stack>
  );
}

function SubscribeButton({
  children,
  priceKey,
}: {
  children: ReactNode;
  priceKey: string;
}) {
  const toast = useToast();
  const mutation = useMutation(async () => {
    try {
      const response = await fetch<PostSubscriptionsResponse>(
        '/subscriptions',
        {
          method: 'POST',
          body: JSON.stringify({ priceKey }),
        },
      );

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
    <Button onClick={mutation.mutate} isPending={mutation.isPending}>
      {children}
    </Button>
  );
}
