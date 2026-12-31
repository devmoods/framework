import { randomUUID } from 'node:crypto';

import { sql } from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';
import { type PullResponse } from '@devmoods/sync-engine';

import {
  createApp,
  createTrip,
  createUser,
  insertItem,
  insertTrip,
  join,
} from './utils.js';

import { postgres } from '../api/setup.js';
import { sync } from '../api/sync.js';

const isolate = testIsolation(postgres);

test(
  'the first to write to a trip owns it',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await createUser('Ola');
    const device = await app.open(owner);
    const stranger = await app.open(await createUser());
    const tripId = randomUUID();

    // Only the trip itself claims it
    for (const response of [
      await stranger.get(`/api/v1/sync/${tripId}`),
      await stranger.push(tripId),
      await stranger.push(tripId, insertItem(randomUUID())),
      await stranger.push(tripId, insertTrip(randomUUID())),
    ]) {
      await expect(response).toMatchResponse(404);
    }

    await expect(
      await device.push(tripId, insertTrip(tripId, 'To the top')),
    ).toMatchResponse(200, expect.objectContaining({ rejected: [] }));
    await expect(await device.get('/api/v1/trips')).toMatchResponse(200, [
      {
        id: tripId,
        name: 'To the top',
        role: 'owner',
        members: [{ id: owner.id, name: 'Ola', role: 'owner' }],
      },
    ]);

    for (const response of [
      await stranger.get(`/api/v1/sync/${tripId}`),
      await stranger.get(`/api/v1/sync/${tripId}/events`),
      await stranger.push(tripId, insertItem(randomUUID())),
      await stranger.post(`/api/v1/trips/${tripId}/invites`),
      await stranger.delete(`/api/v1/trips/${tripId}/members/${owner.id}`),
    ]) {
      await expect(response).toMatchResponse(404);
    }

    await expect(await stranger.get('/api/v1/trips')).toMatchResponse(200, []);
  }),
);

test(
  'syncing needs a login',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();

    await expect(
      await device.get(`/api/v1/sync/${randomUUID()}`),
    ).toMatchResponse(401);
    await expect(await device.get('/api/v1/trips')).toMatchResponse(401);
  }),
);

test(
  'the changes of the one who used the device before are not taken',
  isolate.transaction(async () => {
    const app = await createApp();
    const previous = await createUser();
    const device = await app.open(await createUser());
    const tripId = randomUUID();

    const push = (userId: string) =>
      device.post(
        `/api/v1/sync/${tripId}`,
        [{ operationId: randomUUID(), ...insertTrip(tripId) }],
        { 'X-Sync-User': userId },
      );

    await expect(await push(previous.id)).toMatchResponse(401);

    const { count } = await postgres.get<{ count: number }>(
      sql`SELECT count(*)::int FROM trip_members WHERE trip_id = ${tripId}`,
    );

    expect(count).toBe(0);
  }),
);

test(
  'a trip only has itself and valid rows',
  isolate.transaction(async () => {
    const device = await (await createApp()).open(await createUser());
    const tripId = await createTrip(device);

    const response = await device.push(
      tripId,
      insertTrip(randomUUID(), 'Another trip in the same space'),
      insertItem('not-a-uuid'),
      insertItem(randomUUID(), { quantity: 0 }),
      insertItem(randomUUID(), { name: '' }),
      {
        entity: 'plans',
        id: randomUUID(),
        op: 'insert',
        data: { day: '2026-99-99', time: null, title: 'Never', note: '' },
      },
      insertItem(randomUUID(), { assigneeId: randomUUID() }),
      {
        entity: 'expenses',
        id: randomUUID(),
        op: 'insert',
        data: {
          title: 'Food',
          amount: 100,
          paidById: randomUUID(),
          sharedBy: [],
          spentOn: '2026-05-01',
        },
      },
      insertItem(randomUUID()),
    );

    expect(response.jsonData!.rejected).toHaveLength(7);
  }),
);

test(
  'invited people join, and see everything',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser('Ola'));
    const kari = await createUser('Kari');
    const device = await app.open(kari);
    const tripId = await createTrip(owner);
    await owner.push(tripId, insertItem(randomUUID(), { name: 'Tent' }));

    const { jsonData } = await owner.post<{ url: string }>(
      `/api/v1/trips/${tripId}/invites`,
    );
    const invite = `/api/v1/invites/${jsonData!.url.split('/').at(-1)}`;

    // Before login too, to see what it is about
    const anonymous = await app.open();

    await expect(await anonymous.get(invite)).toMatchResponse(200, {
      tripName: 'Test trip',
      invitedBy: 'Ola',
    });
    await expect(await anonymous.post(`${invite}/accept`)).toMatchResponse(401);

    for (let i = 0; i < 2; i++) {
      await expect(await device.post(`${invite}/accept`)).toMatchResponse(200, {
        tripId,
      });
    }

    const { jsonData: pull } = await device.get<PullResponse>(
      `/api/v1/sync/${tripId}`,
    );

    expect(pull!.changes).toEqual([
      expect.objectContaining({ entity: 'trips' }),
      expect.objectContaining({
        entity: 'items',
        data: expect.objectContaining({ name: 'Tent' }),
      }),
    ]);
    await expect(await device.get('/api/v1/trips')).toMatchResponse(200, [
      expect.objectContaining({
        role: 'member',
        members: [
          expect.objectContaining({ name: 'Ola', role: 'owner' }),
          expect.objectContaining({ name: 'Kari', role: 'member' }),
        ],
      }),
    ]);
  }),
);

test(
  'invitations do not last forever',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const device = await app.open(await createUser());
    const tripId = await createTrip(owner);

    await expect(await join(owner, tripId, device)).toMatchResponse(200);

    const { jsonData } = await owner.post<{ url: string }>(
      `/api/v1/trips/${tripId}/invites`,
    );
    await postgres.query(
      sql`UPDATE trip_invites SET expires_at = now() - interval '1 second'`,
    );
    const token = jsonData!.url.split('/').at(-1);

    await expect(
      await device.post(`/api/v1/invites/${token}/accept`),
    ).toMatchResponse(404);
    await expect(await device.get('/api/v1/invites/guess')).toMatchResponse(
      404,
    );
  }),
);

test.each([
  {
    action: 'revoke invitations for one trip',
    statement: sql`DELETE FROM trip_invites WHERE trip_id = ${randomUUID()}`,
    column: 'trip_id',
  },
  {
    action: 'prune old sync operations',
    statement: sql`DELETE FROM sync_engine_operations WHERE created_at < ${new Date()}`,
    column: 'created_at',
  },
])(
  'Postgres can use an index to $action',
  isolate.transaction(async ({ statement, column }) => {
    // A scan of the whole table can be cheaper in the test database.
    await postgres.query(sql`SET LOCAL enable_seqscan = off`);
    await postgres.query(sql`SET LOCAL enable_bitmapscan = off`);

    const result = await postgres.get<{ 'QUERY PLAN': unknown }>(
      sql`EXPLAIN (FORMAT JSON) ${statement}`,
    );

    expect(result['QUERY PLAN']).toMatchObject([
      {
        Plan: { Plans: [{ 'Index Cond': expect.stringContaining(column) }] },
      },
    ]);
  }),
);

test(
  'who is removed is out, and brings nothing',
  isolate.transaction(async () => {
    const app = await createApp();
    const ola = await createUser('Ola');
    const kari = await createUser('Kari');
    const owner = await app.open(ola);
    const member = await app.open(kari);
    const other = await app.open(await createUser());
    const tripId = await createTrip(owner);
    const { jsonData: oldInvite } = await owner.post<{ url: string }>(
      `/api/v1/trips/${tripId}/invites`,
    );
    await join(owner, tripId, member);
    await join(owner, tripId, other);
    const itemId = randomUUID();
    await member.push(tripId, insertItem(itemId, { assigneeId: kari.id }));
    const { jsonData: before } = await owner.get<PullResponse>(
      `/api/v1/sync/${tripId}`,
    );

    const path = (userId: string) =>
      `/api/v1/trips/${tripId}/members/${userId}`;

    await expect(await other.delete(path(kari.id))).toMatchResponse(403);
    await expect(await owner.delete(path(ola.id))).toMatchResponse(409);
    await expect(await owner.delete(path(randomUUID()))).toMatchResponse(404);
    await expect(await owner.delete(path(kari.id))).toMatchResponse(204);

    await expect(await member.get(`/api/v1/sync/${tripId}`)).toMatchResponse(
      404,
    );
    await expect(
      await member.push(tripId, insertItem(randomUUID())),
    ).toMatchResponse(404);

    // Nor with a link from before
    await expect(
      await member.post(
        `/api/v1/invites/${oldInvite!.url.split('/').at(-1)}/accept`,
      ),
    ).toMatchResponse(404);

    // The devices of the others are told
    const { jsonData: after } = await owner.get<PullResponse>(
      `/api/v1/sync/${tripId}?since=${before!.cursor}`,
    );

    expect(after!.changes).toEqual([
      expect.objectContaining({
        id: itemId,
        data: expect.objectContaining({ assigneeId: null }),
      }),
    ]);
  }),
);

test(
  'members can leave',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const kari = await createUser('Kari');
    const member = await app.open(kari);
    const tripId = await createTrip(owner);
    await join(owner, tripId, member);

    await expect(
      await member.delete(`/api/v1/trips/${tripId}/members/${kari.id}`),
    ).toMatchResponse(204);
    await expect(await member.get('/api/v1/trips')).toMatchResponse(200, []);
  }),
);

test(
  'a deleted trip is gone and can not be taken over',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const stranger = await app.open(await createUser());
    const tripId = await createTrip(owner);
    const { jsonData } = await owner.post<{ url: string }>(
      `/api/v1/trips/${tripId}/invites`,
    );

    await owner.push(tripId, { entity: 'trips', id: tripId, op: 'delete' });

    await expect(await owner.get('/api/v1/trips')).toMatchResponse(200, []);
    await expect(
      await stranger.get(`/api/v1/invites/${jsonData!.url.split('/').at(-1)}`),
    ).toMatchResponse(404);
    await expect(
      await owner.post(`/api/v1/trips/${tripId}/invites`),
    ).toMatchResponse(404);
    await expect(
      await stranger.push(tripId, insertTrip(tripId)),
    ).toMatchResponse(404);

    // Not even when nobody is on it
    await postgres.query(
      sql`DELETE FROM trip_members WHERE trip_id = ${tripId}`,
    );

    await expect(
      await stranger.push(tripId, insertTrip(tripId)),
    ).toMatchResponse(404);

    // And not after `manage prune` has deleted the row of the trip
    await postgres.query(sql`
      UPDATE trips SET deleted_at = now() - interval '100 days'
      WHERE id = ${tripId}
    `);
    await sync.prune({
      before: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
      deletedRows: true,
    });

    expect(
      await postgres.first(sql`SELECT 1 FROM trips WHERE id = ${tripId}`),
    ).toBeNull();

    for (const id of [tripId, tripId.toUpperCase()]) {
      await expect(await stranger.push(id, insertTrip(id))).toMatchResponse(
        404,
      );
    }
  }),
);

// Not isolated: the request must wait for the transaction of the test.
test.each(['make', 'use'])(
  'who is being removed can not %s an invitation meanwhile',
  async (action) => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const kari = await createUser('Kari');
    const member = await app.open(kari);
    const tripId = await createTrip(owner);
    await join(owner, tripId, member);
    const { jsonData } = await owner.post<{ url: string }>(
      `/api/v1/trips/${tripId}/invites`,
    );
    const token = jsonData!.url.split('/').at(-1);

    const request = await postgres.transaction(async () => {
      await postgres.query(
        sql`SELECT 1 FROM trips WHERE id = ${tripId} FOR UPDATE`,
      );
      const pending =
        action === 'make'
          ? member.post(`/api/v1/trips/${tripId}/invites`)
          : member.post(`/api/v1/invites/${token}/accept`);
      // Until it waits for the lock
      await vi.waitFor(async () => {
        const { count } = await postgres.get<{ count: number }>(sql`
          SELECT count(*)::int FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
        `);

        expect(count).toBeGreaterThan(0);
      });
      await postgres.query(sql`
        DELETE FROM trip_members
        WHERE trip_id = ${tripId} AND user_id = ${kari.id}
      `);
      await postgres.query(
        sql`DELETE FROM trip_invites WHERE trip_id = ${tripId}`,
      );
      return { pending };
    });

    await expect(await request.pending).toMatchResponse(404);
    await expect(await member.get('/api/v1/trips')).toMatchResponse(200, []);
  },
);
