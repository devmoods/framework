import {
  Conflict,
  createRouter,
  joinStatements,
  rateLimit,
  sql,
  type SqlStatement,
  UniqueViolationError,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { afterSave } from './afterSave.js';
import { auth } from './auth.js';
import { findReviewableBooking } from './bookings.js';
import {
  bookedRange,
  cabinDetails,
  cabinSearchResult,
  type CabinSummary,
  type CabinDetails,
  isoDate,
  review,
  type BookedRange,
  type Review,
} from './schemas.js';
import { eventStream, memoryCache, postgres, redis } from './setup.js';

import { today } from '../shared/dates.js';

export const router = createRouter();

const PAGE_SIZE = 9;

const cabinColumns = sql`
  cabins.id,
  cabins.slug,
  cabins.name,
  cabins.region,
  cabins.summary,
  cabins.guests,
  cabins.bedrooms,
  cabins.altitude,
  cabins.price_per_night AS "pricePerNight"
`;

const ratingsJoin = sql`
  CROSS JOIN LATERAL (
    SELECT
      round(avg(reviews.rating), 1)::float8 AS rating,
      count(*)::int AS "reviewCount"
    FROM reviews
    WHERE reviews.cabin_id = cabins.id
  ) ratings
`;

const sortOrders = {
  recommended: sql`rating DESC NULLS LAST, "reviewCount" DESC, name`,
  price: sql`"pricePerNight", name`,
  altitude: sql`altitude DESC, name`,
};

const searchQuery = type({
  'region?': 'string',
  'guests?': '/^[1-9]\\d?$/',
  'checkIn?': isoDate,
  'checkOut?': isoDate,
  'sort?': "'recommended' | 'price' | 'altitude'",
  'page?': '/^[1-9]\\d{0,3}$/',
}).narrow(
  ({ checkIn, checkOut }, ctx) =>
    !checkIn ||
    !checkOut ||
    checkIn < checkOut ||
    ctx.reject({ path: ['checkOut'], expected: 'a date after checkIn' }),
);

router.get(
  '/',
  { query: searchQuery, response: cabinSearchResult },
  async ({ query }) => {
    const page = Number(query.page ?? 1);
    const conditions: SqlStatement[] = [sql`cabins.is_published`];

    if (query.region) {
      conditions.push(sql`cabins.region = ${query.region}`);
    }
    if (query.guests) {
      conditions.push(sql`cabins.guests >= ${Number(query.guests)}`);
    }
    if (query.checkIn && query.checkOut) {
      conditions.push(sql`
        NOT EXISTS (
          SELECT 1 FROM bookings
          WHERE bookings.cabin_id = cabins.id
            AND bookings.status = 'confirmed'
            AND daterange(bookings.check_in, bookings.check_out)
              && daterange(${query.checkIn}::date, ${query.checkOut}::date)
        )
      `);
    }

    const where = joinStatements(conditions, ' AND ');
    const sort = query.sort ?? 'recommended';
    const order = sql`ORDER BY ${sortOrders[sort]}`;
    const pagination = sql`LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`;

    // Only the recommended order needs ratings to pick the page.
    const results =
      sort === 'recommended'
        ? sql`
            SELECT cabins.*, ratings.*
            FROM matches cabins ${ratingsJoin}
            ${order} ${pagination}
          `
        : sql`
            SELECT cabins.*, ratings.*
            FROM (
              SELECT * FROM matches
              ${order} ${pagination}
            ) cabins ${ratingsJoin}
          `;

    // Share the availability check. Counting all matches also gives the
    // total when the requested page is empty.
    const { cabins, total } = await postgres.get<{
      cabins: CabinSummary[];
      total: number;
    }>(sql`
      WITH matches AS (
        SELECT ${cabinColumns} FROM cabins WHERE ${where}
      )
      SELECT (SELECT count(*)::int FROM matches) AS total,
             coalesce(json_agg(page ${order}), '[]') AS cabins
      FROM (${results}) page
    `);

    return { cabins, total, page, pageSize: PAGE_SIZE };
  },
);

router.get('/regions', { response: type('string[]') }, async () =>
  memoryCache.wrap('cabins:regions', { expiresMs: 60_000 }, async () => {
    const rows = await postgres.all<{ region: string }>(sql`
      SELECT DISTINCT region FROM cabins WHERE is_published ORDER BY region
    `);
    return rows.map((row) => row.region);
  }),
);

const publishedCabin = (slug: string) =>
  sql`cabins.slug = ${slug} AND cabins.is_published`;

router.get('/:slug', { response: cabinDetails }, ({ params }) =>
  postgres.get<CabinDetails>(sql`
    SELECT ${cabinColumns}, ratings.*, cabins.description, cabins.amenities
    FROM cabins ${ratingsJoin}
    WHERE ${publishedCabin(params.slug)}
  `),
);

type CabinLookup = Pick<
  CabinSummary,
  'id' | 'slug' | 'name' | 'guests' | 'pricePerNight'
>;

/** Creating a booking or review and subscribing to updates need no rating. */
export function getCabinBySlug(slug: string) {
  return postgres.get<CabinLookup>(sql`
    SELECT id, slug, name, guests, price_per_night AS "pricePerNight"
    FROM cabins
    WHERE ${publishedCabin(slug)}
  `);
}

// The outer query finds no row for a hidden or missing cabin (404).
// For a published cabin with no matching rows, json_agg returns null.
async function getCabinList<T>(slug: string, rows: SqlStatement) {
  const { items } = await postgres.get<{ items: T[] | null }>(sql`
    SELECT (SELECT json_agg(item) FROM (${rows}) item) AS items
    FROM cabins
    WHERE ${publishedCabin(slug)}
  `);
  return items ?? [];
}

router.get('/:slug/bookings', { response: bookedRange.array() }, ({ params }) =>
  // Only the dates. Who booked is nobody else's business.
  // Check for overlap from today onward so the bookings_no_overlap
  // index can skip stays that end today or earlier.
  getCabinList<BookedRange>(
    params.slug,
    sql`
      SELECT check_in::text AS "checkIn", check_out::text AS "checkOut"
      FROM bookings
      WHERE cabin_id = cabins.id
        AND status = 'confirmed'
        AND daterange(check_in, check_out) && daterange(${today()}::date, NULL)
      ORDER BY check_in
    `,
  ),
);

const reviewColumns = sql`
  reviews.id,
  reviews.rating,
  reviews.title,
  reviews.content,
  split_part(users.name, ' ', 1) AS author,
  to_char(reviews.created_at, 'YYYY-MM-DD') AS "createdAt"
`;

router.get('/:slug/reviews', { response: review.array() }, ({ params }) =>
  getCabinList<Review>(
    params.slug,
    sql`
      SELECT ${reviewColumns}
      FROM reviews JOIN users ON users.id = reviews.user_id
      WHERE reviews.cabin_id = cabins.id
      ORDER BY reviews.created_at DESC, reviews.id
      LIMIT 50
    `,
  ),
);

export const reviewRateLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'reviews',
  max: 10,
  windowSizeInSeconds: 3600,
  getKey: () => auth.useCurrentUser()!.id,
});

router.post(
  '/:slug/reviews',
  {
    request: type({
      bookingId: 'string.uuid',
      rating: '1 <= number.integer <= 5',
      title: '3 <= string <= 80',
      content: '10 <= string <= 2000',
    }),
    response: review,
    successStatus: 201,
  },
  auth.protect(),
  reviewRateLimit,
  async ({ params, body }) => {
    const user = auth.useCurrentUser()!;
    const cabin = await getCabinBySlug(params.slug);

    const created = await postgres.transaction(async () => {
      await findReviewableBooking({
        bookingId: body.bookingId,
        cabinId: cabin.id,
        userId: user.id,
      });

      try {
        const { id } = await postgres.get<{ id: string }>(sql`
          INSERT INTO reviews ${sql.spreadInsert({
            cabin_id: cabin.id,
            booking_id: body.bookingId,
            user_id: user.id,
            rating: body.rating,
            title: body.title,
            content: body.content,
          })}
          RETURNING id
        `);

        return await postgres.get<Review>(sql`
          SELECT ${reviewColumns}
          FROM reviews JOIN users ON users.id = reviews.user_id
          WHERE reviews.id = ${id}
        `);
      } catch (error) {
        if (error instanceof UniqueViolationError) {
          throw Conflict('You have already reviewed this stay', {
            cause: error,
          });
        }
        throw error;
      }
    });

    await afterSave(() =>
      eventStream.publish(`cabin:${cabin.slug}`, {
        type: 'reviewsChanged',
        slug: cabin.slug,
      }),
    );

    return [201, created];
  },
);
