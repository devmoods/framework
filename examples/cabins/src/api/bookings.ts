import {
  BadRequest,
  Conflict,
  createRouter,
  Forbidden,
  getLogger,
  PostgresError,
  sql,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { afterSave } from './afterSave.js';
import { auth } from './auth.js';
import { getCabinBySlug } from './cabins.js';
import { bookingCancelledEmail, bookingConfirmedEmail } from './emails.js';
import { postSlackMessageJob, sendEmailJob } from './jobs.js';
import { booking, type Booking, isoDate } from './schemas.js';
import { eventStream, postgres } from './setup.js';
import { getUserById, type User } from './users.js';

import {
  addDays,
  countNights,
  formatDateRange,
  today,
} from '../shared/dates.js';
import { calculatePrice } from '../shared/pricing.js';
import { type NewDB } from '../types/db.gen.js';

const logger = getLogger();

export const router = createRouter();

/** How far ahead a cabin can be booked. */
const MAX_DAYS_AHEAD = 365;

const MAX_NIGHTS = 21;

const EXCLUSION_VIOLATION = '23P01';

interface BookingRow extends Omit<
  Booking,
  'cabin' | 'canCancel' | 'canReview'
> {
  slug: string;
  name: string;
  region: string;
  isReviewed: boolean;
}

const bookingQuery = sql`
  SELECT
    bookings.id,
    bookings.check_in::text AS "checkIn",
    bookings.check_out::text AS "checkOut",
    bookings.guests,
    bookings.total_price AS "totalPrice",
    bookings.status,
    cabins.slug,
    cabins.name,
    cabins.region,
    EXISTS (
      SELECT 1 FROM reviews WHERE reviews.booking_id = bookings.id
    ) AS "isReviewed"
  FROM bookings JOIN cabins ON cabins.id = bookings.cabin_id
`;

function toBooking({
  slug,
  name,
  region,
  isReviewed,
  ...row
}: BookingRow): Booking {
  const isConfirmed = row.status === 'confirmed';
  return {
    ...row,
    cabin: { slug, name, region },
    canCancel: isConfirmed && row.checkIn > today(),
    canReview: isConfirmed && row.checkOut <= today() && !isReviewed,
  };
}

/** Somebody else's booking does not exist as far as the user knows. */
async function getBooking(id: string, userId: string) {
  return toBooking(
    await postgres.get<BookingRow>(sql`
      ${bookingQuery} WHERE bookings.id = ${id} AND bookings.user_id = ${userId}
    `),
  );
}

export async function findReviewableBooking({
  bookingId,
  cabinId,
  userId,
}: {
  bookingId: string;
  cabinId: string;
  userId: string;
}) {
  const found = await postgres.first(sql`
    SELECT 1 FROM bookings
    WHERE id = ${bookingId}
      AND cabin_id = ${cabinId}
      AND user_id = ${userId}
      AND status = 'confirmed'
      AND check_out <= ${today()}::date
  `);
  if (!found) {
    throw Forbidden('You can review a cabin after you have stayed there');
  }
}

router.use(auth.protect());

router.get('/', { response: booking.array() }, async () => {
  const user = auth.useCurrentUser()!;
  const rows = await postgres.all<BookingRow>(sql`
    ${bookingQuery}
    WHERE bookings.user_id = ${user.id}
    ORDER BY bookings.check_in DESC, bookings.created_at DESC
  `);
  return rows.map(toBooking);
});

router.get(
  '/:id',
  { params: type({ id: 'string.uuid' }), response: booking },
  ({ params }) => getBooking(params.id, auth.useCurrentUser()!.id),
);

router.post(
  '/',
  {
    request: type({
      slug: 'string',
      checkIn: isoDate,
      checkOut: isoDate,
      guests: 'number.integer >= 1',
    }),
    response: booking,
    successStatus: 201,
  },
  async ({ body }) => {
    const user = auth.useCurrentUser()!;
    const { slug, checkIn, checkOut, guests } = body;
    const cabin = await getCabinBySlug(slug);

    const nights = countNights(checkIn, checkOut);
    if (nights < 1 || nights > MAX_NIGHTS) {
      throw BadRequest({
        checkOut: [`A stay is from 1 to ${MAX_NIGHTS} nights`],
      });
    }
    if (checkIn < today() || checkIn > addDays(today(), MAX_DAYS_AHEAD)) {
      throw BadRequest({
        checkIn: [`Pick a date within the next ${MAX_DAYS_AHEAD} days`],
      });
    }
    if (guests > cabin.guests) {
      throw BadRequest({
        guests: [`${cabin.name} has room for ${cabin.guests} guests`],
      });
    }

    const price = calculatePrice({
      pricePerNight: cabin.pricePerNight,
      checkIn,
      checkOut,
      isMember: user.isMember,
    });

    const created = await postgres.transaction(async () => {
      try {
        const { id } = await postgres.get<{ id: string }>(sql`
          INSERT INTO bookings ${sql.spreadInsert<NewDB['bookings']>({
            cabin_id: cabin.id,
            user_id: user.id,
            check_in: checkIn,
            check_out: checkOut,
            guests,
            total_price: price.total,
          })}
          RETURNING id
        `);
        return await getBooking(id, user.id);
      } catch (error) {
        if (
          error instanceof PostgresError &&
          error.code === EXCLUSION_VIOLATION
        ) {
          throw Conflict('Somebody else has booked some of these nights', {
            cause: error,
          });
        }
        throw error;
      }
    });

    logger.info('cabin booked', { bookingId: created.id, slug });

    await afterSave(
      () => notify(slug),
      () => sendEmailJob.delay(bookingConfirmedEmail(user, created)),
      () =>
        postSlackMessageJob.delay({
          message: `${cabin.name} booked ${formatDateRange(checkIn, checkOut)} for ${price.total} kr`,
        }),
    );

    return [201, created];
  },
);

router.delete(
  '/:id',
  { params: type({ id: 'string.uuid' }), response: booking },
  ({ params }) => cancelBooking(params.id, auth.useCurrentUser()!),
);

async function cancelBooking(id: string, guest: User) {
  const cancelled = await postgres.transaction(async () => {
    const result = await postgres.query(sql`
      UPDATE bookings
      SET status = 'cancelled', cancelled_at = now()
      WHERE id = ${id}
        AND user_id = ${guest.id}
        AND status = 'confirmed'
        AND check_in > ${today()}::date
    `);
    const current = await getBooking(id, guest.id);
    if (result.rowCount === 0) {
      throw Conflict('This booking can no longer be cancelled');
    }
    return current;
  });

  logger.info('booking cancelled', { bookingId: cancelled.id });

  await afterSave(
    () => notify(cancelled.cabin.slug),
    () => sendEmailJob.delay(bookingCancelledEmail(guest, cancelled)),
  );

  return cancelled;
}

/** For the admin: cancels the booking of any guest, who gets the email. */
export async function cancelBookingForGuest(id: string) {
  const { userId } = await postgres.get<{ userId: string }>(sql`
    SELECT user_id AS "userId" FROM bookings WHERE id = ${id}
  `);

  return cancelBooking(id, await getUserById(userId));
}

/** Tell everybody looking at the cabin that the calendar changed. */
async function notify(slug: string) {
  await eventStream.publish(`cabin:${slug}`, {
    type: 'availabilityChanged',
    slug,
  });
}

interface ReminderRow {
  id: string;
  email: string;
  userName: string;
  cabinName: string;
  checkIn: string;
  checkOut: string;
}

/**
 * Sends a reminder for the stays that start tomorrow. Run from cron with
 * `bin/server manage send-reminders`, some times a day: a stay is only marked
 * when its reminder is in the queue, so the next run takes what failed.
 */
export async function sendReminders(
  send: (reminder: ReminderRow) => Promise<unknown>,
) {
  const due = await postgres.all<{ id: string }>(sql`
    SELECT id FROM bookings
    WHERE status = 'confirmed'
      AND reminder_sent_at IS NULL
      AND check_in = ${addDays(today(), 1)}::date
  `);

  const result = { sent: 0, failed: 0 };

  for (const { id } of due) {
    try {
      await postgres.transaction(async () => {
        const reminder = await postgres.first<ReminderRow>(sql`
          UPDATE bookings
          SET reminder_sent_at = now()
          FROM users, cabins
          WHERE bookings.id = ${id}
            AND users.id = bookings.user_id
            AND cabins.id = bookings.cabin_id
            AND bookings.status = 'confirmed'
            AND bookings.reminder_sent_at IS NULL
          RETURNING
            bookings.id,
            users.email,
            users.name AS "userName",
            cabins.name AS "cabinName",
            bookings.check_in::text AS "checkIn",
            bookings.check_out::text AS "checkOut"
        `);
        // Another run was faster, or it was cancelled just now
        if (reminder) {
          await send(reminder);
          result.sent += 1;
        }
      });
    } catch (error) {
      logger.error(error as Error, 'could not send reminder', { id });
      result.failed += 1;
    }
  }
  return result;
}
