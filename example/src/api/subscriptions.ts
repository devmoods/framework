import { config } from '@devmoods/config';
import {
  BadRequest,
  createRouter,
  getLogger,
  respond,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { auth } from './auth.js';
import { postgres, redisCache } from './setup.js';
import { getStripe } from './stripe.js';
import { getUserByStripeCustomerId, updateStripeCustomer } from './users.js';

const logger = getLogger();

const paymentInterval = type("'month' | 'year'");

const subscriptionPlan = type({
  providerId: 'string',
  planKey: 'string',
  name: 'string',
  isRecommended: 'boolean',
  prices: type({
    priceKey: 'string',
    value: 'number',
    currency: 'string',
    paymentInterval: paymentInterval,
    providerId: 'string',
  }).array(),
});

export const router = createRouter();

router.get('/success', {}, auth.protect(), async () => {
  const user = auth.useCurrentUser()!;
  const customerId = user.stripeCustomerId!;
  await updateStripeSubscription(customerId);
  logger.info('stripe success', {
    user: user.id,
    stripeCustomerId: customerId,
  });
  return 200;
});

router.get(
  '/plans',
  {
    response: subscriptionPlan.array(),
  },
  async () => {
    return getPlans();
  },
);

router.post(
  '/',
  {
    request: type({
      priceKey: 'string',
    }),
    response: type({
      url: 'string',
    }),
  },
  auth.protect(),
  async (req) => {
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

      await postgres.transaction(async () => {
        await updateStripeCustomer(user.id, customer.id, null);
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
      success_url: `${config.PUBLIC_URL}/`,
      line_items: [
        {
          price: price.providerId,
          quantity: 1,
        },
      ],
    });

    return respond(201, { url: checkout.url ?? '' });
  },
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

  const plans = await getPlans();

  await postgres.transaction(async () => {
    const user = await getUserByStripeCustomerId(customerId);

    if (subscriptions.data.length === 0) {
      await updateStripeCustomer(user.id, customerId, null);
      return;
    }

    // We only support one subscription per customer
    const subscription = subscriptions.data[0]!;

    const price = plans
      .flatMap((plan) => plan.prices)
      .find((p) => p.providerId === subscription.items.data[0]?.price.id)!;

    await updateStripeCustomer(user.id, customerId, {
      planKey: price.priceKey,
      provider: 'stripe',
      providerSubscriptionId: subscription.id,
      status: subscription.status,
      periodStart: new Date(
        subscription.items.data[0]!.current_period_start * 1000,
      ),
      periodEnd: new Date(
        subscription.items.data[0]!.current_period_end * 1000,
      ),
      metadata: JSON.parse(JSON.stringify(subscription)),
    });
  });
}

/**
 * Fetch plans from Stripe and add them to our cache.
 */
function getPlans() {
  const stripe = getStripe();
  return redisCache.wrap(
    'plans:priced',
    { expiresMs: 1000 * 60 * 60 },
    async () => {
      const products = await stripe.products
        .list({ active: true, limit: 100 })
        .autoPagingToArray({ limit: 10000 });
      logger.info('fetched products from stripe', { count: products.length });

      const prices = await stripe.prices
        .list({ active: true, limit: 100 })
        .autoPagingToArray({ limit: 10000 });
      logger.info('fetched prices from stripe', { count: prices.length });

      return products.flatMap((product) => {
        const productPrices = prices.filter(
          (price) =>
            price.product === product.id &&
            price.type === 'recurring' &&
            (price.recurring?.interval === 'month' ||
              price.recurring?.interval === 'year') &&
            price.lookup_key != null &&
            price.unit_amount != null,
        );

        if (productPrices.length === 0) {
          return [];
        }

        return [
          subscriptionPlan.assert({
            providerId: product.id,
            name: product.name,
            planKey: product.metadata?.['plan_id'] ?? '',
            isRecommended: product.metadata?.['recommended'] === '1',
            prices: productPrices.map((price) => ({
              priceKey: price.lookup_key!,
              value: price.unit_amount! / 100,
              paymentInterval: price.recurring?.interval,
              currency: price.currency.toUpperCase(),
              providerId: price.id,
            })),
          }),
        ];
      });
    },
  );
}
