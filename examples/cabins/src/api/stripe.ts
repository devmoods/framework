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

let stripe: Stripe | undefined;

export function isStripeConfigured() {
  return config.STRIPE_SECRET_KEY !== '';
}

export function getStripe() {
  stripe ??= new Stripe(config.STRIPE_SECRET_KEY);
  return stripe;
}

const handledEvents = new Set<Stripe.Event.Type>([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.paid',
  'invoice.payment_failed',
]);

interface StripeWebhookRouterOptions {
  onEvent: (event: Stripe.Event) => Promise<void>;
}

export function createStripeWebhookRouter({
  onEvent,
}: StripeWebhookRouterOptions) {
  const router = createRouter();

  router.post(
    '/',
    {},
    csrf({ exempt: true }),
    // The signature is for the exact bytes, so do not parse the body.
    express.raw({ type: 'application/json' }),
    async (req) => {
      const signature = req.headers['stripe-signature'];
      if (typeof signature !== 'string') {
        throw BadRequest('Missing signature');
      }

      let event: Stripe.Event;
      try {
        event = Stripe.webhooks.constructEvent(
          req.body as Buffer,
          signature,
          config.STRIPE_WEBHOOK_SECRET,
        );
      } catch (error) {
        throw BadRequest('Invalid signature', { cause: error });
      }

      if (handledEvents.has(event.type)) {
        await onEvent(event);
      }
      logger.info('stripe webhook received', {
        id: event.id,
        type: event.type,
      });

      return { received: true };
    },
  );

  return router.getRouter();
}
