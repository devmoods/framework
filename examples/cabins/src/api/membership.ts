import { config } from '@devmoods/config';
import {
  BadRequest,
  createRouter,
  getLogger,
  sql,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { auth } from './auth.js';
import { postgres, redisCache } from './setup.js';
import { getStripe, isStripeConfigured } from './stripe.js';
import { getUserByStripeCustomerId, updateUser, type User } from './users.js';

import { type DB } from '../types/db.gen.js';

const logger = getLogger();

export const router = createRouter();

const plan = type({
  priceKey: 'string',
  priceId: 'string',
  name: 'string',
  amount: 'number',
  currency: 'string',
  interval: "'month' | 'year'",
});

export type Plan = typeof plan.infer;

router.get('/plans', { response: plan.array() }, () => getPlans());

router.post(
  '/',
  {
    request: type({ priceKey: 'string' }),
    response: type({ url: 'string' }),
    successStatus: 201,
  },
  auth.protect(),
  async ({ body }) => {
    const user = auth.useCurrentUser()!;
    const selected = (await getPlans()).find(
      ({ priceKey }) => priceKey === body.priceKey,
    );

    if (!selected) {
      throw BadRequest({ priceKey: ['There is no such plan'] });
    }
    if (user.isMember) {
      throw BadRequest({ priceKey: ['You are a member already'] });
    }

    const stripe = getStripe();
    const customer = await getOrCreateCustomer(user);

    const checkout = await stripe.checkout.sessions.create({
      customer,
      mode: 'subscription',
      success_url: `${config.PUBLIC_URL}/membership/welcome`,
      cancel_url: `${config.PUBLIC_URL}/membership`,
      line_items: [{ price: selected.priceId, quantity: 1 }],
    });

    return [201, { url: checkout.url ?? '' }];
  },
);

/**
 * Stripe is called outside of a transaction: if it is slow, it must not hold on
 * to a connection. Two requests at the same time can then make two customers.
 * The one that is saved first is used by both, so no webhook is for nobody.
 */
async function getOrCreateCustomer(user: User) {
  if (user.stripeCustomerId) {
    return user.stripeCustomerId;
  }
  const customer = await getStripe().customers.create({
    email: user.email,
    metadata: { userId: user.id },
  });
  const { stripe_customer_id: saved } = await postgres.get<
    Pick<DB['users'], 'stripe_customer_id'>
  >(sql`
    UPDATE users
    SET
      stripe_customer_id = COALESCE(stripe_customer_id, ${customer.id}),
      updated_at = now()
    WHERE id = ${user.id}
    RETURNING stripe_customer_id
  `);
  return saved!;
}

/**
 * The user is back from Stripe. The webhook may be slower than the redirect,
 * so fetch the subscription now.
 */
router.post('/sync', {}, auth.protect(), async () => {
  const { stripeCustomerId } = auth.useCurrentUser()!;
  if (!stripeCustomerId) {
    throw BadRequest('You have not started a membership');
  }
  await syncMembership(stripeCustomerId);
  return 204;
});

/** Save the current state from Stripe. Runs on webhooks, in any order. */
export async function syncMembership(customer: string): Promise<void> {
  const { data } = await getStripe().subscriptions.list({
    customer,
    limit: 1,
    status: 'all',
  });

  // One membership per customer
  const subscription = data[0];

  const user = await getUserByStripeCustomerId(customer);
  await updateUser(user.id, {
    stripe_subscription: subscription
      ? {
          id: subscription.id,
          status: subscription.status,
          priceKey: subscription.items.data[0]?.price.lookup_key ?? null,
        }
      : null,
  });

  logger.info('membership synced', {
    userId: user.id,
    status: subscription?.status,
  });
}

/**
 * The recurring prices in Stripe that have a lookup key. Without Stripe there
 * are no plans, and the rest of the app works.
 */
async function getPlans(): Promise<Plan[]> {
  if (!isStripeConfigured()) {
    return [];
  }

  return redisCache.wrap(
    'membership:plans',
    { expiresMs: 60 * 60 * 1000 },
    async () => {
      const prices = await getStripe()
        .prices.list({
          active: true,
          type: 'recurring',
          limit: 100,
          expand: ['data.product'],
        })
        .autoPagingToArray({ limit: 1000 });

      return prices.flatMap((price) => {
        const { product } = price;
        const interval = price.recurring?.interval;
        if (
          price.lookup_key == null ||
          price.unit_amount == null ||
          typeof product === 'string' ||
          product.deleted ||
          (interval !== 'month' && interval !== 'year')
        ) {
          return [];
        }
        return [
          {
            priceKey: price.lookup_key,
            priceId: price.id,
            name: product.name,
            amount: price.unit_amount / 100,
            currency: price.currency.toUpperCase(),
            interval: interval as Plan['interval'],
          },
        ];
      });
    },
  );
}
