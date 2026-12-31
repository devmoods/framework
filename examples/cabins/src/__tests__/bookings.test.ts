import { randomUUID } from 'node:crypto';

import { sql } from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import {
  createApp,
  createBooking,
  createCabin,
  createTestUser,
  inDays,
} from './utils.js';

import { sendReminders } from '../api/bookings.js';
import { sendEmailJob } from '../api/jobs.js';
import { type Booking } from '../api/schemas.js';
import { postgres } from '../api/setup.js';
import * as dates from '../shared/dates.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  const delay = async () => randomUUID();
  return {
    ...original,
    sendEmailJob: { ...original.sendEmailJob, delay: vi.fn(delay) },
    postSlackMessageJob: { ...original.postSlackMessageJob, delay },
  };
});

const isolate = testIsolation(postgres);

beforeEach(() => {
  vi.mocked(sendEmailJob.delay).mockResolvedValue(randomUUID());
});

const sentSubjects = () =>
  vi.mocked(sendEmailJob.delay).mock.calls.map(([email]) => email!.subject);

test(
  'a stay can be booked, seen and cancelled by the guest only',
  isolate.transaction(async () => {
    const app = await createApp();
    const guest = await app.visit(await createTestUser());
    const stranger = await app.visit(await createTestUser());
    const { slug } = await createCabin();
    const stay = { slug, checkIn: inDays(3), checkOut: inDays(5), guests: 2 };

    const anonymous = await app.visit();

    await expect(
      await anonymous.post('/api/v1/bookings', stay),
    ).toMatchResponse(401);

    const response = await guest.post('/api/v1/bookings', stay);

    await expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        status: 'confirmed',
        // Two nights and the cleaning
        totalPrice: 2450,
        canCancel: true,
        canReview: false,
      }),
    );
    expect(sentSubjects()).toEqual([expect.stringContaining('is yours')]);

    const path = `/api/v1/bookings/${(response.jsonData as Booking).id}`;

    await expect(await guest.get(path)).toMatchResponse(200);
    await expect(await guest.get('/api/v1/bookings')).toMatchResponse(200, [
      response.jsonData,
    ]);
    await expect(await stranger.get(path)).toMatchResponse(404);
    await expect(await stranger.get('/api/v1/bookings')).toMatchResponse(
      200,
      [],
    );
    await expect(await stranger.delete(path)).toMatchResponse(404);

    await expect(await guest.delete(path)).toMatchResponse(
      200,
      expect.objectContaining({ status: 'cancelled', canCancel: false }),
    );
    await expect(await guest.delete(path)).toMatchResponse(409);
    expect(sentSubjects()).toEqual([
      expect.any(String),
      expect.stringContaining('Cancelled'),
    ]);

    // Now the dates are free
    await expect(await stranger.post('/api/v1/bookings', stay)).toMatchResponse(
      201,
    );
  }),
);

test(
  'the booking list reads the Oslo date once per request',
  isolate.transaction(async () => {
    const user = await createTestUser();
    const guest = await (await createApp()).visit(user);
    const cabin = await createCabin();
    await createBooking(cabin.id, user.id, '2026-05-01', '2026-05-03');
    await createBooking(cabin.id, user.id, '2026-05-03', '2026-05-05');
    const today = vi.spyOn(dates, 'today').mockReturnValue('2026-05-02');

    const list = async () =>
      (await guest.get<Booking[]>('/api/v1/bookings')).jsonData;

    expect(await list()).toMatchObject([
      { canCancel: true, canReview: false },
      { canCancel: false, canReview: false },
    ]);
    expect(today).toHaveBeenCalledOnce();

    today.mockReturnValue('2026-05-03');

    expect(await list()).toMatchObject([
      { canCancel: false, canReview: false },
      { canCancel: false, canReview: true },
    ]);
    expect(today).toHaveBeenCalledTimes(2);
  }),
);

test(
  'a cabin can not be booked twice for the same night',
  isolate.transaction(async () => {
    const app = await createApp();
    const guest = await app.visit(await createTestUser());
    const { slug } = await createCabin();
    const book = (checkIn: number, checkOut: number) =>
      guest.post('/api/v1/bookings', {
        slug,
        checkIn: inDays(checkIn),
        checkOut: inDays(checkOut),
        guests: 1,
      });

    await expect(await book(10, 13)).toMatchResponse(201);
    await expect(await book(12, 14)).toMatchResponse(
      409,
      expect.objectContaining({
        detail: 'Somebody else has booked some of these nights',
      }),
    );
    await expect(await book(11, 12)).toMatchResponse(409);
    await expect(await book(13, 14)).toMatchResponse(201);
    await expect(await book(9, 10)).toMatchResponse(201);
  }),
);

// Not isolated: two requests at a time can not share a transaction.
test('only one of two bookings at the same time gets the cabin', async () => {
  const app = await createApp();
  const { slug } = await createCabin();
  const guests = [
    await app.visit(await createTestUser()),
    await app.visit(await createTestUser()),
  ];

  const responses = await Promise.all(
    guests.map((guest) =>
      guest.post('/api/v1/bookings', {
        slug,
        checkIn: inDays(2),
        checkOut: inDays(4),
        guests: 1,
      }),
    ),
  );

  expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
    201, 409,
  ]);
});

test(
  'a stay must be within the rules',
  isolate.transaction(async () => {
    const app = await createApp();
    const guest = await app.visit(await createTestUser());
    const { slug } = await createCabin({ guests: 4 });
    const book = (checkIn: string, checkOut: string, guests = 1) =>
      guest.post('/api/v1/bookings', { slug, checkIn, checkOut, guests });

    await expect(await book(inDays(-1), inDays(1))).toMatchResponse(400);
    await expect(await book(inDays(366), inDays(367))).toMatchResponse(400);
    await expect(await book(inDays(3), inDays(3))).toMatchResponse(400);
    await expect(await book(inDays(3), inDays(2))).toMatchResponse(400);
    await expect(await book(inDays(3), inDays(25))).toMatchResponse(400);
    await expect(await book(inDays(3), inDays(4), 5)).toMatchResponse(400);
    await expect(await book('soon', inDays(4))).toMatchResponse(400);
    await expect(await guest.get('/api/v1/bookings/1')).toMatchResponse(400);
    await expect(
      await guest.get(`/api/v1/bookings/${randomUUID()}`),
    ).toMatchResponse(404);
  }),
);

test(
  'members get a discount',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createTestUser();
    await postgres.query(sql`
      UPDATE users SET stripe_subscription = '{"status": "active"}'
      WHERE id = ${user.id}
    `);
    const guest = await app.visit(user);
    const { slug } = await createCabin();

    await expect(
      await guest.post('/api/v1/bookings', {
        slug,
        checkIn: inDays(3),
        checkOut: inDays(5),
        guests: 1,
      }),
    ).toMatchResponse(201, expect.objectContaining({ totalPrice: 2250 }));
  }),
);

test(
  'a stay that has started can not be cancelled',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createTestUser();
    const guest = await app.visit(user);
    const cabin = await createCabin();
    const { id } = await createBooking(cabin.id, user.id, inDays(0), inDays(2));

    await expect(await guest.delete(`/api/v1/bookings/${id}`)).toMatchResponse(
      409,
    );
  }),
);

test(
  'PostgreSQL can look up reminders by check-in date in the index',
  isolate.transaction(async () => {
    // A table scan can cost less on the empty test database.
    await postgres.query(sql`SET LOCAL enable_seqscan = off`);
    await postgres.query(sql`SET LOCAL enable_bitmapscan = off`);
    const queries = vi.spyOn(postgres, 'all');

    await sendReminders(async () => {});

    const plan = await postgres.get<{ 'QUERY PLAN': unknown }>(
      sql`EXPLAIN (FORMAT JSON) `.append(queries.mock.lastCall![0]),
    );

    expect(plan['QUERY PLAN']).toMatchObject([
      { Plan: { 'Index Cond': expect.stringContaining('check_in') } },
    ]);
  }),
);

test(
  'reminders are sent once, the day before',
  isolate.transaction(async () => {
    const user = await createTestUser();
    const cabin = await createCabin();
    await createBooking(cabin.id, user.id, inDays(1), inDays(2));
    await createBooking(cabin.id, user.id, inDays(2), inDays(3));

    const send = vi.fn(async () => {});
    send.mockRejectedValueOnce(new Error('Faktory is down'));

    // What fails is taken the next time
    expect(await sendReminders(send)).toEqual({ sent: 0, failed: 1 });
    expect(await sendReminders(send)).toEqual({ sent: 1, failed: 0 });
    expect(await sendReminders(send)).toEqual({ sent: 0, failed: 0 });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ email: user.email, checkIn: inDays(1) }),
    );
  }),
);

test(
  'a stay is booked and cancelled also when the job queue is down',
  isolate.transaction(async () => {
    const guest = await (await createApp()).visit(await createTestUser());
    const { slug } = await createCabin();
    vi.mocked(sendEmailJob.delay).mockRejectedValue(new Error('down'));

    const response = await guest.post('/api/v1/bookings', {
      slug,
      checkIn: inDays(3),
      checkOut: inDays(5),
      guests: 1,
    });

    await expect(response).toMatchResponse(201);

    const { id } = response.jsonData as Booking;

    await expect(await guest.delete(`/api/v1/bookings/${id}`)).toMatchResponse(
      200,
    );
  }),
);
