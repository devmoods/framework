import { randomUUID } from 'node:crypto';

import { sql } from '@devmoods/express-extras';
import { type ServerOperation } from '@devmoods/sync-engine/server';

import { postgres } from './setup.js';
import { sync } from './sync.js';
import { getOrCreateUserByEmail } from './users.js';

import { addDays, toDay } from '../shared/days.js';

/** A trip for `ola@example.com` and `kari@example.com`. */
export async function seed() {
  const ola = (await getOrCreateUserByEmail('ola@example.com'))!;
  const kari = (await getOrCreateUserByEmail('kari@example.com'))!;
  const tripId = randomUUID();
  const startsOn = addDays(toDay(new Date()), 9);

  await postgres.query(sql`
    INSERT INTO trip_members ${sql.spreadInsert([
      { trip_id: tripId, user_id: ola.id, role: 'owner' },
      { trip_id: tripId, user_id: kari.id, role: 'member' },
    ])}
  `);

  const insert = (
    entity: string,
    data: Record<string, unknown>,
    id: string = randomUUID(),
  ): ServerOperation => ({ entity, id, op: 'insert', data });

  const item = (
    category: string,
    name: string,
    { quantity = 1, assigneeId = null as string | null, packed = false } = {},
  ) => insert('items', { category, name, quantity, assigneeId, packed });

  const { rejected } = await sync.apply(
    tripId,
    [
      insert(
        'trips',
        {
          name: 'Skarvet on skis',
          destination: 'Hallingskarvet',
          startsOn,
          endsOn: addDays(startsOn, 2),
        },
        tripId,
      ),
      item('Safety', 'First aid kit', { assigneeId: kari.id, packed: true }),
      item('Safety', 'Map and compass', { assigneeId: ola.id }),
      item('Safety', 'Wind sack'),
      item('Food', 'Freeze-dried dinners', { quantity: 4 }),
      item('Food', 'Oranges', { quantity: 6, assigneeId: ola.id }),
      item('Food', 'Coffee', { assigneeId: kari.id }),
      item('Clothes', 'Wool underwear', { quantity: 2, packed: true }),
      item('Clothes', 'Down jacket'),
      item('Cabin', 'Candles', { quantity: 5 }),
      item('Cabin', 'Matches'),
      insert('plans', {
        day: startsOn,
        time: '16:07',
        title: 'Train to Finse',
        note: 'Seats 14 and 15 in coach 4.',
      }),
      insert('plans', {
        day: addDays(startsOn, 1),
        time: '09:00',
        title: 'Up to the ridge',
        note: 'Turn around at 13:00, no matter what.',
      }),
      insert('plans', {
        day: addDays(startsOn, 1),
        time: null,
        title: 'Dinner: reindeer stew',
        note: '',
      }),
      insert('expenses', {
        title: 'Train tickets',
        amount: 99_800,
        paidById: ola.id,
        sharedBy: [ola.id, kari.id],
        spentOn: startsOn,
      }),
      insert('expenses', {
        title: 'Food',
        amount: 64_350,
        paidById: kari.id,
        sharedBy: [ola.id, kari.id],
        spentOn: startsOn,
      }),
    ],
    { userId: ola.id },
  );

  if (rejected.length > 0) {
    throw new Error(rejected.map(({ reason }) => reason).join(', '));
  }
}
