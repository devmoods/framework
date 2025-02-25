import {
  BadRequest,
  getLogger,
  route,
  validateBody,
} from '@devmoods/express-extras';
import { Router } from 'express';

import { auth } from './auth.js';
import { config, postgres, redisCache } from './setup.js';
import { getStripe } from './stripe.js';
import { getUserByStripeCustomerId, updateStripeCustomer } from './users.js';
import { type SubscriptionPlan } from '../types/api.js';

const logger = getLogger();

export const router = Router();

router.get(
  '/success',
  auth.middleware(),
  route(async () => {
    const user = auth.useCurrentUser()!;
    const customerId = user.stripeCustomerId!;
    await updateStripeSubscription(customerId);
    logger.info('stripe success', {
      user: user.id,
      stripeCustomerId: customerId,
    });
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

    const stripe = getStripe();

    if (!validPriceKeys.includes(priceKey)) {
      throw BadRequest(`Invalid plan: ${priceKey}`);
    }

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
