import { sql, type SqlStatement } from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';

import {
  createApp,
  createBooking,
  createCabin,
  createTestUser,
  inDays,
} from './utils.js';

import { type cabinSearchResult, type CabinSummary } from '../api/schemas.js';
import { postgres } from '../api/setup.js';
import * as dates from '../shared/dates.js';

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
  'price and altitude keep the order and ratings on the second page',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const user = await createTestUser();

    for (let i = 0; i < 9; i++) {
      await createCabin({ name: `High ${i}` });
    }

    const birch = await createCabin({
      name: 'Birch',
      price_per_night: 1500,
      altitude: 800,
    });
    await createCabin({ name: 'Ash', price_per_night: 1500, altitude: 600 });
    await createCabin({ name: 'Hidden', is_published: false });
    await createCabin({ name: 'Small', guests: 2 });
    const stay = await createBooking(birch.id, user.id, inDays(-3), inDays(-1));
    await postgres.query(sql`
      INSERT INTO reviews (cabin_id, booking_id, user_id, rating, title, content)
      VALUES (${birch.id}, ${stay.id}, ${user.id}, 5, 'Great', 'A lovely stay')
    `);

    const search = async (query: string) => {
      const response = await visitor.get<typeof cabinSearchResult.infer>(
        `/api/v1/cabins?guests=3&${query}`,
      );
      return response.jsonData!;
    };

    const rated = { name: 'Birch', rating: 5, reviewCount: 1 };
    const unrated = { name: 'Ash', rating: null, reviewCount: 0 };

    expect(await search('sort=price&page=2')).toMatchObject({
      cabins: [unrated, rated],
      total: 11,
      page: 2,
      pageSize: 9,
    });
    expect((await search('sort=altitude&page=2')).cabins).toMatchObject([
      rated,
      unrated,
    ]);
    expect((await search('sort=recommended')).cabins[0]).toMatchObject(rated);
    expect((await search('sort=price&page=3')).cabins).toEqual([]);
  }),
);

async function tableScans(
  table: 'bookings' | 'reviews',
  statement: SqlStatement | string,
) {
  interface Plan {
    'Node Type': string;
    'Relation Name'?: string;
    'Index Cond'?: string;
    'Actual Rows': number;
    'Actual Loops': number;
    Plans?: Plan[];
  }

  const scans = (node: Plan): Plan[] =>
    node['Relation Name'] === table
      ? [node]
      : (node.Plans ?? []).flatMap(scans);

  const result = await postgres.get<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
    sql`EXPLAIN (ANALYZE, FORMAT JSON) `.append(statement),
  );
  return scans(result['QUERY PLAN'][0].Plan);
}

async function createReviewedCabin() {
  const user = await createTestUser();
  const cabin = await createCabin();

  // Review 520 is the newest. The others have the same timestamp.
  await postgres.query(sql`
    WITH stays AS (
      INSERT INTO bookings (cabin_id, user_id, check_in, check_out, guests, total_price)
      SELECT ${cabin.id}, ${user.id}, current_date - n - 1, current_date - n, 2, 1000
      FROM generate_series(1, 520) n
      RETURNING id, current_date - check_out AS n
    )
    INSERT INTO reviews (id, cabin_id, booking_id, user_id, rating, title, content, created_at)
    SELECT lpad(n::text, 32, '0')::uuid, ${cabin.id}, id, ${user.id}, 5, 'Stay ' || n,
      'A nice stay', CASE WHEN n = 520 THEN current_date ELSE current_date - 1 END
    FROM stays
  `);
  // On an empty table the two review indexes can cost the same.
  await postgres.query(sql`ANALYZE reviews`);
  return cabin;
}

test(
  'the default search can read ratings from the index alone',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    await createReviewedCabin();
    await postgres.query(sql`SET LOCAL enable_seqscan = off`);
    await postgres.query(sql`SET LOCAL enable_bitmapscan = off`);

    const queries = vi.spyOn(postgres, 'get');
    await visitor.get('/api/v1/cabins');

    expect(
      await tableScans('reviews', queries.mock.lastCall![0]),
    ).toMatchObject([{ 'Node Type': 'Index Only Scan' }]);
  }),
);

test.each(['price', 'altitude'])(
  'sorting by %s reads reviews only for the cabins on the page',
  isolate.transaction(async (sort: string) => {
    const visitor = await (await createApp()).visit();

    for (let i = 0; i < 11; i++) {
      await createCabin({ name: `Cabin ${i}` });
    }

    const queries = vi.spyOn(postgres, 'get');
    await visitor.get(`/api/v1/cabins?sort=${sort}&page=2`);

    expect(
      await tableScans('reviews', queries.mock.lastCall![0]),
    ).toMatchObject([{ 'Actual Loops': 2 }]);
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

test.each(['recommended', 'price', 'altitude'])(
  'sorting by %s checks bookings once and keeps the total past the last page',
  isolate.transaction(async (sort: string) => {
    const visitor = await (await createApp()).visit();
    const user = await createTestUser();
    const taken = await createCabin({ name: 'Booked' });
    await createBooking(taken.id, user.id, '2027-02-10', '2027-02-13');

    for (let i = 0; i < 10; i++) {
      await createCabin({ name: `Cabin ${i}` });
    }

    const search = async (page: number) => {
      const response = await visitor.get<typeof cabinSearchResult.infer>(
        `/api/v1/cabins?checkIn=2027-02-11&checkOut=2027-02-12&sort=${sort}&page=${page}`,
      );
      return response.jsonData!;
    };

    const single = vi.spyOn(postgres, 'get');
    const lists = vi.spyOn(postgres, 'all');

    const second = await search(2);
    const statements = [...single.mock.calls, ...lists.mock.calls];

    expect(second).toMatchObject({ cabins: [{ name: 'Cabin 9' }], total: 10 });
    expect(statements).toHaveLength(1);
    expect(await tableScans('bookings', statements[0]![0])).toHaveLength(1);
    expect(await search(3)).toEqual({
      cabins: [],
      total: 10,
      page: 3,
      pageSize: 9,
    });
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

test.each(['bookings', 'reviews'])(
  'GET /api/v1/cabins/:slug/%s distinguishes an empty list from a hidden or missing cabin',
  isolate.transaction(async (list: string) => {
    const visitor = await (await createApp()).visit();
    const cabin = await createCabin();
    const hidden = await createCabin({ is_published: false });
    const user = await createTestUser();
    const stay = await createBooking(
      hidden.id,
      user.id,
      inDays(-3),
      inDays(-1),
    );
    await createBooking(hidden.id, user.id, inDays(1), inDays(3));
    await postgres.query(sql`
      INSERT INTO reviews (cabin_id, booking_id, user_id, rating, title, content)
      VALUES (${hidden.id}, ${stay.id}, ${user.id}, 5, 'Great', 'A lovely stay')
    `);

    const get = (slug: string) => visitor.get(`/api/v1/cabins/${slug}/${list}`);

    await expect(await get(cabin.slug)).toMatchResponse(200, []);
    await expect(await get(hidden.slug)).toMatchResponse(404);
    await expect(await get('unknown')).toMatchResponse(404);
  }),
);

test.each(['bookings', 'reviews'])(
  'GET /api/v1/cabins/:slug/%s uses one query and skips the ratings',
  isolate.transaction(async (list: string) => {
    const visitor = await (await createApp()).visit();
    const { slug } = await createCabin();
    const lookups = vi.spyOn(postgres, 'get');
    const lists = vi.spyOn(postgres, 'all');

    await visitor.get(`/api/v1/cabins/${slug}/${list}`);
    const queries = [...lookups.mock.calls, ...lists.mock.calls];

    expect(queries).toHaveLength(1);
    expect(await tableScans('reviews', queries[0]![0])).toHaveLength(
      list === 'reviews' ? 1 : 0,
    );
  }),
);

test(
  'the calendar shows only the dates of current and future confirmed stays',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const user = await createTestUser();
    const cabin = await createCabin();
    const path = `/api/v1/cabins/${cabin.slug}/bookings`;
    const today = vi.spyOn(dates, 'today').mockReturnValue('2026-05-03');
    const book = (checkIn: string, checkOut: string) =>
      createBooking(cabin.id, user.id, checkIn, checkOut);

    await book('2026-05-08', '2026-05-10');
    await book('2026-05-01', '2026-05-03');
    await book('2026-05-03', '2026-05-05');
    const cancelled = await book('2026-05-06', '2026-05-07');
    await postgres.query(sql`
      UPDATE bookings SET status = 'cancelled' WHERE id = ${cancelled.id}
    `);

    const stays = [
      { checkIn: '2026-05-03', checkOut: '2026-05-05' },
      { checkIn: '2026-05-08', checkOut: '2026-05-10' },
    ];

    await expect(await visitor.get(path)).toMatchResponse(200, stays);

    today.mockReturnValue('2026-05-04');

    await expect(await visitor.get(path)).toMatchResponse(200, stays);
  }),
);

test(
  'the calendar can skip past stays in the index',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const { slug } = await createCabin();
    await postgres.query(sql`SET LOCAL enable_seqscan = off`);
    await postgres.query(sql`SET LOCAL enable_bitmapscan = off`);

    const queries = vi.spyOn(postgres, 'get');
    await visitor.get(`/api/v1/cabins/${slug}/bookings`);

    expect(
      await tableScans('bookings', queries.mock.lastCall![0]),
    ).toMatchObject([{ 'Index Cond': expect.stringContaining('&&') }]);
  }),
);

test(
  'the guest book can stop after the newest 50 reviews, breaking ties by id',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const cabin = await createReviewedCabin();

    const queries = vi.spyOn(postgres, 'get');
    const response = await visitor.get<{ title: string }[]>(
      `/api/v1/cabins/${cabin.slug}/reviews`,
    );

    expect(response.jsonData!.map((review) => review.title)).toEqual([
      'Stay 520',
      ...Array.from({ length: 49 }, (_, i) => `Stay ${i + 1}`),
    ]);
    expect(
      await tableScans('reviews', queries.mock.lastCall![0]),
    ).toMatchObject([{ 'Actual Rows': 50, 'Actual Loops': 1 }]);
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
