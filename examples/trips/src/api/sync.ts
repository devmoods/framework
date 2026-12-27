import { NotFound, sql, Unauthorized } from '@devmoods/express-extras';
import {
  createSyncEngine,
  type InferEntities,
  type Operation,
} from '@devmoods/sync-engine/server';
import { type } from 'arktype';

import { auth } from './auth.js';
import { events, postgres } from './setup.js';

import { isDay } from '../shared/days.js';

interface Context {
  userId: string;
}

const uuid = type('string.uuid');
const day = type.string.narrow(
  (value, ctx) => isDay(value) || ctx.mustBe('a day like 2026-07-01'),
);
const time = type.string.matching(/^([01]\d|2[0-3]):[0-5]\d$/);

export async function isMember(tripId: string, userId: string) {
  const found = await postgres.first(sql`
    SELECT 1 FROM trip_members
    WHERE trip_id = ${tripId} AND user_id = ${userId}
  `);
  return found != null;
}

/**
 * Trips are made on the device, maybe offline, so the server first hears of
 * one when it is inserted. The one who does that becomes the owner.
 *
 * A trip that has been there, or has members, is never claimed again.
 */
async function claim(tripId: string, userId: string) {
  const result = await postgres.query(sql`
    INSERT INTO trip_members (trip_id, user_id, role)
    SELECT ${tripId}::uuid, ${userId}::uuid, 'owner'
    WHERE NOT EXISTS (
      SELECT 1 FROM trip_members WHERE trip_id = ${tripId}::uuid
    )
    AND NOT EXISTS (SELECT 1 FROM trips WHERE id = ${tripId}::uuid)
    -- Still there after the trip is pruned. The IDs are text, and our client
    -- makes them in lower case.
    AND NOT EXISTS (
      SELECT 1 FROM sync_engine_spaces WHERE space_id = ${tripId}::uuid::text
    )
    ON CONFLICT DO NOTHING
  `);
  return result.rowCount === 1;
}

/** Whether the first that is sent is the trip itself. */
function insertsTrip(tripId: string, operations: Operation[]) {
  const first = operations[0];
  return (
    first?.op === 'insert' && first.entity === 'trips' && first.id === tripId
  );
}

export const sync = createSyncEngine({
  postgres,
  events,
  spaceColumn: 'trip_id',
  spaceId: uuid,
  async authorize({ spaceId, access, req }): Promise<Context> {
    const { id: userId } = auth.useCurrentUser()!;
    if ((req.get('X-Sync-User') ?? userId) !== userId) {
      // Changes from the one who used the device before
      throw Unauthorized();
    }
    if (
      (await isMember(spaceId, userId)) ||
      (access === 'write' &&
        insertsTrip(spaceId, req.body) &&
        (await claim(spaceId, userId)))
    ) {
      return { userId };
    }
    // Not 403: nobody needs to know which trips there are.
    throw NotFound('There is no such trip');
  },
  entities: {
    trips: {
      table: 'trips',
      id: uuid,
      fields: {
        name: type('0 < string <= 80'),
        destination: type('string <= 120'),
        startsOn: day.or('null'),
        endsOn: day.or('null'),
      },
      defaults: ({ userId }) => ({ created_by: userId }),
    },
    items: {
      table: 'items',
      id: uuid,
      fields: {
        name: type('0 < string <= 120'),
        category: type('0 < string <= 40'),
        quantity: type('1 <= number.integer <= 99'),
        assigneeId: uuid.or('null'),
        packed: type('boolean'),
      },
      defaults: ({ userId }) => ({ created_by: userId }),
    },
    plans: {
      table: 'plans',
      id: uuid,
      fields: {
        day,
        time: time.or('null'),
        title: type('0 < string <= 120'),
        note: type('string <= 2000'),
      },
      defaults: ({ userId }) => ({ created_by: userId }),
    },
    expenses: {
      table: 'expenses',
      id: uuid,
      fields: {
        title: type('0 < string <= 120'),
        amount: type('1 <= number.integer <= 100000000'),
        paidById: uuid,
        sharedBy: uuid.array().atLeastLength(1),
        spentOn: day,
      },
      defaults: ({ userId }) => ({ created_by: userId }),
    },
  },
});

export type Entities = InferEntities<typeof sync>;
