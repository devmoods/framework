import { overrideConfig } from '@devmoods/config';
import { testIsolation } from '@devmoods/postgres/vitest';

import type * as StripeModule from '../api/stripe.js';

import { createApp, createTestUser } from './utils.js';

import { processStripeWebhookJob } from '../api/jobs.js';
import { postgres, redisCache } from '../api/setup.js';
import { getStripe } from '../api/stripe.js';
import { getUserById } from '../api/users.js';

vi.mock('../api/stripe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof StripeModule>()),
  getStripe: vi.fn(),
}));

const isolate = testIsolation(postgres);

const price = {
  id: 'price_1',
  lookup_key: 'member_year',
  unit_amount: 49000,
  currency: 'nok',
  recurring: { interval: 'year' },
  product: { name: 'Member' },
};

/** The part of Stripe that the app uses. */
function fakeStripe(subscriptions: unknown[] = []) {
  const stripe = {
    prices: {
      list: () => ({
        autoPagingToArray: async () => [price, { ...price, lookup_key: null }],
      }),
    },
    customers: {
      create: vi.fn<(...args: unknown[]) => Promise<{ id: string }>>(
        async () => ({ id: 'cus_1' }),
      ),
    },
    checkout: {
      sessions: { create: vi.fn(async () => ({ url: 'https://stripe/pay' })) },
    },
    subscriptions: { list: async () => ({ data: subscriptions }) },
  };
  vi.mocked(getStripe).mockReturnValue(
    stripe as unknown as ReturnType<typeof getStripe>,
  );
  return stripe;
}

beforeEach(async () => {
  onTestFinished(overrideConfig({ STRIPE_SECRET_KEY: 'sk_test' }));
  await redisCache.clear('membership:plans');
});

test(
  'a user can pay for a membership in Stripe',
  isolate.transaction(async () => {
    const stripe = fakeStripe();
    const app = await createApp();
    const user = await createTestUser();
    const visitor = await app.visit(user);

    await expect(await visitor.get('/api/v1/membership/plans')).toMatchResponse(
      200,
      [
        {
          priceKey: 'member_year',
          priceId: 'price_1',
          name: 'Member',
          amount: 490,
          currency: 'NOK',
          interval: 'year',
        },
      ],
    );

    const join = (priceKey: string, client = visitor) =>
      client.post('/api/v1/membership', { priceKey });

    await expect(await join('member_year', await app.visit())).toMatchResponse(
      401,
    );
    await expect(await join('unknown')).toMatchResponse(400);
    await expect(await join('member_year')).toMatchResponse(201, {
      url: 'https://stripe/pay',
    });
    // The same customer is used the next time
    await expect(await join('member_year')).toMatchResponse(201);
    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    expect((await getUserById(user.id)).stripeCustomerId).toBe('cus_1');
  }),
);

// Not isolated: two requests at a time can not share a transaction.
test('two checkouts at the same time use one customer', async () => {
  const stripe = fakeStripe();
  stripe.customers.create.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { id: `cus_${crypto.randomUUID()}` };
  });
  const visitor = await (await createApp()).visit(await createTestUser());
  const join = () =>
    visitor.post('/api/v1/membership', { priceKey: 'member_year' });

  for (const response of await Promise.all([join(), join()])) {
    await expect(response).toMatchResponse(201);
  }
  expect(stripe.customers.create).toHaveBeenCalledTimes(1);
});

test(
  'a webhook makes the user a member, and ends it',
  isolate.transaction(async () => {
    fakeStripe();
    const user = await createTestUser();
    const visitor = await (await createApp()).visit(user);
    await visitor.post('/api/v1/membership', { priceKey: 'member_year' });

    const receive = (data: object) =>
      processStripeWebhookJob.execute(
        { data: { object: data } } as Parameters<
          typeof processStripeWebhookJob.execute
        >[0],
        {},
      );
    const isMember = async () => (await getUserById(user.id)).isMember;

    fakeStripe([
      { id: 'sub_1', status: 'active', items: { data: [{ price }] } },
    ]);
    await receive({ customer: null });
    expect(await isMember()).toBe(false);
    await receive({ customer: 'cus_1' });
    expect(await isMember()).toBe(true);

    // Members can not join again
    await expect(
      await visitor.post('/api/v1/membership', { priceKey: 'member_year' }),
    ).toMatchResponse(400);

    fakeStripe([{ id: 'sub_1', status: 'canceled', items: { data: [] } }]);
    await expect(await visitor.post('/api/v1/membership/sync')).toMatchResponse(
      204,
    );
    expect(await isMember()).toBe(false);

    fakeStripe([]);
    await receive({ customer: 'cus_1' });
    expect(await isMember()).toBe(false);
  }),
);
