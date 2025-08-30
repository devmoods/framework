import {
  BadRequest,
  createRouter,
  csrf,
  getLogger,
} from '@devmoods/express-extras';
import express from 'express';
import Stripe from 'stripe';

import { config } from './setup.js';

const logger = getLogger();

let _stripe: Stripe;
export function getStripe() {
  if (!_stripe) {
    _stripe = new Stripe(config.value.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

interface StripeWebhookRouterOptions {
  onEvent: (customerId: string, event: Stripe.Event) => Promise<void>;
}

export function createStripeWebhookRouter({
  onEvent,
}: StripeWebhookRouterOptions) {
  const stripeWebhookRouter = createRouter();
  stripeWebhookRouter.post(
    '/',
    {},
    csrf({ exempt: true }),
    express.raw({ type: 'application/json' }),
    async (req) => {
      const stripe = getStripe();

      const body = req.body;
      const signature = req.headers['stripe-signature'];

      if (typeof signature !== 'string') {
        throw BadRequest('Invalid signature');
      }

      let event: Stripe.Event;

      try {
        event = stripe.webhooks.constructEvent(
          body as string,
          signature,
          config.value.STRIPE_WEBHOOK_SECRET,
        );
        await processEvent(event);
        logger.info('stripe webhook processed', { event });
      } catch (err: any) {
        logger.error(err);
        throw err;
      }

      return {
        received: true,
      };
    },
  );

  const allowedEvents: Stripe.Event.Type[] = [
    'checkout.session.completed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'customer.subscription.paused',
    'customer.subscription.resumed',
    'customer.subscription.pending_update_applied',
    'customer.subscription.pending_update_expired',
    'customer.subscription.trial_will_end',
    'invoice.paid',
    'invoice.payment_failed',
    'invoice.payment_action_required',
    'invoice.upcoming',
    'invoice.marked_uncollectible',
    'invoice.payment_succeeded',
    'payment_intent.succeeded',
    'payment_intent.payment_failed',
    'payment_intent.canceled',
  ];

  async function processEvent(event: Stripe.Event) {
    if (!allowedEvents.includes(event.type)) {
      return;
    }

    const { customer: customerId } = event?.data?.object as {
      customer: string;
    };

    if (typeof customerId !== 'string') {
      throw new Error(
        `Stripe customer ID isn't string.\nEvent type: ${event.type}`,
      );
    }

    await onEvent(customerId, event);
  }

  return stripeWebhookRouter.getRouter();
}
