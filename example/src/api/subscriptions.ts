import {
  BadRequest,
  csrf,
  getLogger,
  route,
  validateBody,
} from '@devmoods/express-extras';
import express, { Router } from 'express';
import Stripe from 'stripe';

import { auth } from './auth.js';
import { config, postgres, redisCache } from './setup.js';
import { getUserByStripeCustomerId, updateStripeCustomer } from './users.js';
import { type SubscriptionPlan } from '../types/api.js';

let _stripe: Stripe;
function getStripe() {
  if (!_stripe) {
    _stripe = new Stripe(config.value.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

const logger = getLogger();

export const router = Router();

router.get(
  '/success',
  auth.middleware(),
  route(async () => {
    const user = auth.useCurrentUser()!;
    const stripeCustomerId = user.stripeCustomerId!;
    await updateStripeSubscription(stripeCustomerId);
    logger.info('stripe success', { user: user.id, stripeCustomerId });
    return 200;
  }),
);

router.get(
  '/plans',
  route(async () => {
    return getPlans();
  }),
);

router.post(
  '/',
  auth.middleware(),
  validateBody({
    type: 'object',
    properties: {
      plan: { type: 'string' },
    },
    required: ['plan'],
  }),
  route<{ plan: string }>(async (req) => {
    const user = auth.useCurrentUser()!;

    const planKey = req.body.plan;
    const plans = await getPlans();
    const validPlanKeys = plans.flatMap((plan) => plan.prices.map((p) => p.id));

    if (!validPlanKeys.includes(planKey)) {
      throw BadRequest(`Invalid plan: ${planKey}`);
    }

    const stripe = getStripe();

    let stripeCustomerId = user.stripeCustomerId;

    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: {
          userId: user.id,
        },
      });

      await postgres.transaction(async (tx) => {
        await updateStripeCustomer(tx, user.id, customer.id, {
          status: 'none',
        });
      });

      stripeCustomerId = customer.id;
    }

    const price = plans
      .flatMap((plan) => plan.prices)
      .find((p) => p.id === planKey)!;

    const checkout = await stripe.checkout.sessions.create({
      customer: stripeCustomerId,
      mode: 'subscription',
      success_url: `${config.value.PUBLIC_URL}/subscribed`,
      line_items: [
        {
          price: price.stripeId,
          quantity: 1,
        },
      ],
    });

    return [201, { url: checkout.url }];
  }),
);

export const stripeWebhookRouter = Router();
stripeWebhookRouter.post(
  '/',
  csrf({ excempt: true }),
  express.raw({ type: 'application/json' }),
  route(async (req) => {
    const body = req.body;
    const signature = req.headers['stripe-signature'];

    if (typeof signature !== 'string') {
      throw BadRequest('Invalid signature');
    }

    const stripe = getStripe();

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
  }),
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

  await updateStripeSubscription(customerId);
}

export async function updateStripeSubscription(customerId: string) {
  const stripe = getStripe();

  logger.info('updateStripeSubscription', { customerId });

  const subscriptions = await stripe.subscriptions.list({
    customer: customerId,
    limit: 1,
    status: 'all',
    expand: ['data.default_payment_method'],
  });

  logger.info('updateStripeSubscription.subscriptions', { subscriptions });

  if (subscriptions.data.length === 0) {
    const subData = { status: 'none' };
    await postgres.transaction(async (tx) => {
      const user = await getUserByStripeCustomerId(tx, customerId);
      await updateStripeCustomer(tx, user.id, customerId, subData);
    });
    return subData;
  }

  // For now we only support one subscription per customer
  const subscription = subscriptions.data[0];

  const subscriptionData = {
    subscriptionId: subscription.id,
    status: subscription.status,
    priceId: subscription.items.data[0].price.id,
    currentPeriodEnd: subscription.current_period_end,
    currentPeriodStart: subscription.current_period_start,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    paymentMethod:
      subscription.default_payment_method &&
      typeof subscription.default_payment_method !== 'string'
        ? {
            brand: subscription.default_payment_method.card?.brand ?? null,
            last4: subscription.default_payment_method.card?.last4 ?? null,
          }
        : null,
  };

  await postgres.transaction(async (tx) => {
    const user = await getUserByStripeCustomerId(tx, customerId);
    await updateStripeCustomer(tx, user.id, customerId, subscriptionData);
  });
}

/**
 * Fetch plans from Stripe and add them to our cache.
 */
function getPlans() {
  const stripe = getStripe();
  return redisCache.wrap('plans', { expiresMs: 1000 * 60 * 60 }, async () => {
    const products = await stripe.products.list({
      active: true,
      expand: ['data.default_price'],
    });

    const prices = await stripe.prices.list({});

    return products.data.map((product) => {
      const productPrices = prices.data.filter(
        (price) => price.product === product.id,
      );

      return {
        id: product.id,
        name: product.name,
        isRecommended: product.metadata?.['recommended'] === '1',
        prices: productPrices.map((price) => ({
          id: price.lookup_key || price.id,
          value: (price.unit_amount || 0) / 100,
          paymentInterval: price.recurring?.interval as any,
          currency: price.currency.toUpperCase(),
          stripeId: price.id,
        })),
      } satisfies SubscriptionPlan;
    });
  });
}
