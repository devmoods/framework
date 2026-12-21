import { testIsolation } from '@devmoods/postgres/vitest';

import {
  createApp,
  createBooking,
  createCabin,
  createTestUser,
  inDays,
} from './utils.js';

import { type CabinSummary } from '../api/schemas.js';
import { postgres } from '../api/setup.js';

const isolate = testIsolation(postgres);

const names = (response: { jsonData?: { cabins: CabinSummary[] } }) =>
  response.jsonData!.cabins.map((cabin) => cabin.name);

test(
  'GET /api/v1/cabins filters and sorts',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    await createCabin({ name: 'Small', guests: 2, price_per_night: 500 });
    await createCabin({ name: 'Big', guests: 10, price_per_night: 300 });
    await createCabin({ name: 'Far', guests: 10, region: 'Far away' });
    await createCabin({ name: 'Hidden', is_published: false });

    const get = (search: string) =>
      visitor.get<{ cabins: CabinSummary[] }>(`/api/v1/cabins${search}`);

    expect(names(await get(''))).toEqual(['Big', 'Far', 'Small']);
    expect(names(await get('?sort=price'))).toEqual(['Big', 'Small', 'Far']);
    expect(names(await get('?guests=3'))).toEqual(['Big', 'Far']);
    expect(names(await get('?region=Far%20away'))).toEqual(['Far']);
    expect(names(await get('?page=2'))).toEqual([]);
    await expect(await visitor.get('/api/v1/cabins/regions')).toMatchResponse(
      200,
      ['Far away', 'Testheimen'],
    );
  }),
);

test(
  'GET /api/v1/cabins leaves out cabins that are taken',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const user = await createTestUser();
    const cabin = await createCabin();
    await createBooking(cabin.id, user.id, inDays(10), inDays(13));

    const search = async (checkIn: number, checkOut: number) => {
      const response = await visitor.get<{ total: number }>(
        `/api/v1/cabins?checkIn=${inDays(checkIn)}&checkOut=${inDays(checkOut)}`,
      );
      return response.jsonData!.total;
    };

    expect(await search(8, 11)).toBe(0);
    expect(await search(11, 12)).toBe(0);
    // The old guests leave the day the new ones arrive
    expect(await search(8, 10)).toBe(1);
    expect(await search(13, 15)).toBe(1);
  }),
);

test('GET /api/v1/cabins refuses a search that makes no sense', async () => {
  const visitor = await (await createApp()).visit();

  for (const search of [
    'checkIn=2026-02-31&checkOut=2026-03-02',
    'checkIn=2026-03-02&checkOut=2026-03-01',
    'guests=0',
    'sort=unknown',
    'page=-1',
  ]) {
    await expect(await visitor.get(`/api/v1/cabins?${search}`)).toMatchResponse(
      400,
    );
  }
});

test(
  'GET /api/v1/cabins/:slug',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const { slug } = await createCabin();

    await expect(await visitor.get(`/api/v1/cabins/${slug}`)).toMatchResponse(
      200,
      expect.objectContaining({
        slug,
        pricePerNight: 1000,
        rating: null,
        reviewCount: 0,
        amenities: ['Wood stove'],
      }),
    );
    await expect(await visitor.get('/api/v1/cabins/unknown')).toMatchResponse(
      404,
    );

    const hidden = await createCabin({ is_published: false });

    await expect(
      await visitor.get(`/api/v1/cabins/${hidden.slug}`),
    ).toMatchResponse(404);
  }),
);

test(
  'GET /api/v1/cabins/:slug/bookings shows dates and nothing about the guests',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const user = await createTestUser();
    const cabin = await createCabin();
    await createBooking(cabin.id, user.id, inDays(-10), inDays(-8));
    await createBooking(cabin.id, user.id, inDays(3), inDays(5));

    await expect(
      await visitor.get(`/api/v1/cabins/${cabin.slug}/bookings`),
    ).toMatchResponse(200, [{ checkIn: inDays(3), checkOut: inDays(5) }]);
  }),
);

test(
  'POST /api/v1/cabins/:slug/reviews takes one review per finished stay',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createTestUser('Kari Nordmann');
    const visitor = await app.visit(user);
    const cabin = await createCabin();
    const past = await createBooking(cabin.id, user.id, inDays(-5), inDays(-2));
    const coming = await createBooking(cabin.id, user.id, inDays(5), inDays(7));

    const review = (bookingId: string, client = visitor, rating = 4) =>
      client.post(`/api/v1/cabins/${cabin.slug}/reviews`, {
        bookingId,
        rating,
        title: 'Very nice',
        content: 'We want to come back here',
      });

    await expect(await review(past.id, await app.visit())).toMatchResponse(401);

    const stranger = await app.visit(await createTestUser());

    await expect(await review(past.id, stranger)).toMatchResponse(403);
    await expect(await review(coming.id)).toMatchResponse(403);
    await expect(await review(past.id, visitor, 6)).toMatchResponse(400);

    await expect(await review(past.id)).toMatchResponse(
      201,
      expect.objectContaining({ author: 'Kari', rating: 4 }),
    );
    await expect(await review(past.id)).toMatchResponse(409);

    await expect(
      await visitor.get(`/api/v1/cabins/${cabin.slug}/reviews`),
    ).toMatchResponse(200, [expect.objectContaining({ title: 'Very nice' })]);
    await expect(
      await visitor.get(`/api/v1/cabins/${cabin.slug}`),
    ).toMatchResponse(
      200,
      expect.objectContaining({ rating: 4, reviewCount: 1 }),
    );
  }),
);
