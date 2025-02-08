import {
  Button,
  cx,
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
import { type PaymentInterval, type SubscriptionPlan } from '../types/api.js';

export function SubscriptionBanner({ plans }: { plans: SubscriptionPlan[] }) {
  const currentUser = useCurrentUser();

  if (currentUser?.subscriptionPlan) {
    return null;
  }

  return <PricingTable plans={plans} />;
}

function PricingTable({ plans }: { plans: SubscriptionPlan[] }) {
  const [paymentInterval, setPaymentInterval] =
    useState<PaymentInterval>('month');

  return (
    <Stack alignItems="center">
      <div>
        <RadioGroup
          as={Stack}
          horizontal
          variant="toggleGroup"
          value={paymentInterval}
          onChange={(e) =>
            setPaymentInterval(e.target.value as PaymentInterval)
          }
        >
          <Radio value="month">Monthly</Radio>
          <Radio value="year">Yearly</Radio>
        </RadioGroup>
      </div>
      <Stack horizontal>
        {plans.map((plan) => (
          <Panel
            key={plan.id}
            elevation="1"
            style={{
              transform: plan.isRecommended ? 'scale(1.12)' : undefined,
            }}
          >
            <Stack>
              <h2
                className={cx(
                  'dmk-text-title2',
                  plan.isRecommended && 'dmk-text-600',
                )}
              >
                {plan.name}
              </h2>
              <Stack horizontal>
                {plan.prices
                  .filter((p) => p.paymentInterval === paymentInterval)
                  .map((price) => (
                    <SubscribeButton key={price.id} plan={price.id}>
                      {price.value} {price.currency}
                      <span className="dmk-text-muted">
                        / {paymentInterval}
                      </span>
                    </SubscribeButton>
                  ))}
              </Stack>
            </Stack>
          </Panel>
        ))}
      </Stack>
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
