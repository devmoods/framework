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
      priceKey: { type: 'string' },
    },
    required: ['priceKey'],
  }),
  route<{ priceKey: string }>(async (req) => {
    const user = auth.useCurrentUser()!;

    const priceKey = req.body.priceKey;
    const plans = await getPlans();
    const validPriceKeys = plans.flatMap((plan) =>
      plan.prices.map((p) => p.priceKey),
    );

    if (!validPriceKeys.includes(priceKey)) {
      throw BadRequest(`Invalid plan: ${priceKey}`);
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
        await updateStripeCustomer(tx, user.id, customer.id, null);
      });

      logger.info('stripe customer created', { userId: user.id, customer });

      stripeCustomerId = customer.id;
    }

    const price = plans
      .flatMap((plan) => plan.prices)
      .find((p) => p.priceKey === priceKey)!;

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

/**
 * Update our database with the latest subscription data from Stripe.
 */
export async function updateStripeSubscription(
  customerId: string,
): Promise<void> {
  const stripe = getStripe();

  logger.info('updateStripeSubscription', { customerId });

  const subscriptions = await stripe.subscriptions.list({
    customer: customerId,
    limit: 1,
    status: 'all',
    expand: ['data.default_payment_method'],
  });

  logger.info('updateStripeSubscription.subscriptions', { subscriptions });

  await postgres.transaction(async (tx) => {
    const user = await getUserByStripeCustomerId(tx, customerId);

    if (subscriptions.data.length === 0) {
      await updateStripeCustomer(tx, user.id, customerId, null);
      return;
    }

    // We only support one subscription per customer
    const subscription = subscriptions.data[0];

    const price = await getPriceById(subscription.items.data[0].price.id);

    await updateStripeCustomer(tx, user.id, customerId, {
      planKey: price.priceKey,
      provider: 'stripe',
      providerSubscriptionId: subscription.id,
      status: subscription.status,
      periodStart: new Date(subscription.current_period_start * 1000),
      periodEnd: new Date(subscription.current_period_end * 1000),
      metadata: JSON.parse(JSON.stringify(subscription)),
    });
  });
}

/**
 * Fetch plans from Stripe and add them to our cache.
 */
function getPlans() {
  const stripe = getStripe();
  return redisCache.wrap('plans', { expiresMs: 1000 * 60 * 60 }, async () => {
    const products = await stripe.products.list({ active: true });
    logger.info('fetched products from stripe', { products });

    const prices = await stripe.prices.list({ active: true });
    logger.info('fetched prices from stripe', { prices });

    return products.data.map((product) => {
      const productPrices = prices.data.filter(
        (price) => price.product === product.id,
      );

      return {
        stripeId: product.id,
        name: product.name,
        planKey: product.metadata?.['plan_id'],
        isRecommended: product.metadata?.['recommended'] === '1',
        prices: productPrices.map((price) => ({
          priceKey: price.lookup_key!,
          value: (price.unit_amount || 0) / 100,
          paymentInterval: price.recurring?.interval as any,
          currency: price.currency.toUpperCase(),
          stripeId: price.id,
        })),
      } satisfies SubscriptionPlan;
    });
  });
}

async function getPriceById(stripeId: string) {
  const plans = await getPlans();
  const price = plans
    .flatMap((plan) => plan.prices)
    .find((p) => p.stripeId === stripeId)!;
  return price;
}
