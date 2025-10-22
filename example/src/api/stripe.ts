import { config } from '@devmoods/config';
import {
  BadRequest,
  createRouter,
  csrf,
  getLogger,
} from '@devmoods/express-extras';
import express from 'express';
import Stripe from 'stripe';

const logger = getLogger();

let _stripe: Stripe;
export function getStripe() {
  if (!_stripe) {
    _stripe = new Stripe(config.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

interface StripeWebhookRouterOptions {
  onEvent: (event: Stripe.Event) => Promise<void> | void;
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

      let event: Stripe.Event | null = null;

      try {
        event = stripe.webhooks.constructEvent(
          body as string,
          signature,
          config.STRIPE_WEBHOOK_SECRET,
        );
        await processEvent(event);
        logger.info('stripe webhook processed', { event });
      } catch (err: any) {
        logger.error(err, 'failed to process stripe webhook', { event });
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

    await onEvent(event);
  }

  return stripeWebhookRouter.getRouter();
}
