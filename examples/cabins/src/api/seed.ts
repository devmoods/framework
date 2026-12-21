import { sql } from '@devmoods/express-extras';

import { postgres } from './setup.js';
import { createUser, type User } from './users.js';

import { addDays, today } from '../shared/dates.js';
import { calculatePrice } from '../shared/pricing.js';
import { type DB } from '../types/db.gen.js';

const cabins = [
  {
    slug: 'steinbu',
    name: 'Steinbu',
    region: 'Jotunheimen',
    summary:
      'Stone hut under the highest peaks, with a stove that never sleeps.',
    description:
      'Steinbu is built of the stones it stands on. You walk in from the road in two hours, and from the door you have eight peaks above 2000 metres to pick from.\n\nThe hut has a big stove, a small library and no mobile signal. Water comes from the stream behind the house.',
    guests: 8,
    bedrooms: 3,
    altitude: 1340,
    price_per_night: 1450,
    amenities: ['Wood stove', 'Gas cooker', 'Sauna', 'Boot room'],
  },
  {
    slug: 'fjordgløtt',
    name: 'Fjordgløtt',
    region: 'Sunnmøre',
    summary: 'Red cabin on a ledge, with the fjord straight down.',
    description:
      'From the terrace you see the ferry as a small toy far below. The cabin is renovated, with big windows towards the fjord and the sun until late in the evening.\n\nThere is a road all the way, and a steep path down to the swimming place.',
    guests: 6,
    bedrooms: 2,
    altitude: 420,
    price_per_night: 1950,
    amenities: ['Electricity', 'Shower', 'Wi-Fi', 'Car charger'],
  },
  {
    slug: 'vidda-stasjon',
    name: 'Vidda stasjon',
    region: 'Hardangervidda',
    summary: 'Old weather station in the middle of the plateau.',
    description:
      'For forty years somebody lived here to read the thermometer. Now you can do it. The station lies by the marked ski trail, one day from the closest road.\n\nThe big living room has room for the whole group, and the drying room has room for all their clothes.',
    guests: 12,
    bedrooms: 5,
    altitude: 1260,
    price_per_night: 2200,
    amenities: ['Wood stove', 'Drying room', 'Ski trail', 'Solar power'],
  },
  {
    slug: 'granlia',
    name: 'Granlia',
    region: 'Rondane',
    summary:
      'Timber cabin in the spruce forest, right by the cross-country trails.',
    description:
      'Granlia is the cabin for the first trip with children. The sledging hill is outside the door, the trails are flat, and the shop is ten minutes away by car.',
    guests: 7,
    bedrooms: 3,
    altitude: 870,
    price_per_night: 1250,
    amenities: ['Electricity', 'Dishwasher', 'Ski trail', 'Sledges'],
  },
  {
    slug: 'nordlysbua',
    name: 'Nordlysbua',
    region: 'Lyngen',
    summary:
      'Glass in the roof, so you can watch the northern lights from bed.',
    description:
      'A small cabin for two, north of the Arctic Circle. From September to March the sky does the work. The rest of the year the sun never gets tired.\n\nThe ski tours in the Lyngen Alps start at sea level and end at 1300 metres.',
    guests: 2,
    bedrooms: 1,
    altitude: 60,
    price_per_night: 1750,
    amenities: ['Electricity', 'Glass roof', 'Sauna', 'Kitchen'],
  },
  {
    slug: 'sæterstua',
    name: 'Sæterstua',
    region: 'Rondane',
    summary: 'Summer farm with goats as the closest neighbours.',
    description:
      'The farm made cheese here until 1974. The neighbours still do, and you can buy it from them in July. The house is simple: candles, a gas cooker and an outhouse with a view.',
    guests: 5,
    bedrooms: 2,
    altitude: 980,
    price_per_night: 790,
    amenities: ['Wood stove', 'Gas cooker', 'Outhouse', 'Dogs welcome'],
  },
  {
    slug: 'breheim',
    name: 'Breheim',
    region: 'Jotunheimen',
    summary: 'Base camp for the glacier, with ropes and crampons to borrow.',
    description:
      'The glacier arm ends one kilometre from the door. Guides start from the yard every morning in summer. In winter there is nobody else in the valley.',
    guests: 10,
    bedrooms: 4,
    altitude: 1080,
    price_per_night: 1680,
    amenities: ['Electricity', 'Shower', 'Boot room', 'Glacier gear'],
  },
  {
    slug: 'havtunet',
    name: 'Havtunet',
    region: 'Lofoten',
    summary: 'Fisherman’s cabin on poles over the water.',
    description:
      'You can fish from the bedroom window, and some do. The cabin has a rowing boat, two kayaks and a kitchen made for frying what you catch.',
    guests: 6,
    bedrooms: 3,
    altitude: 2,
    price_per_night: 2150,
    amenities: ['Electricity', 'Rowing boat', 'Kayaks', 'Wi-Fi'],
  },
  {
    slug: 'skarvet',
    name: 'Skarvet',
    region: 'Hallingskarvet',
    summary: 'Small hut on the ridge for those who like wind.',
    description:
      'The wind comes from the west and has come a long way. Inside there are two bunks, a stove and a guest book from 1931.',
    guests: 4,
    bedrooms: 1,
    altitude: 1620,
    price_per_night: 690,
    amenities: ['Wood stove', 'Guest book', 'Dogs welcome'],
  },
  {
    slug: 'elvebrakka',
    name: 'Elvebrakka',
    region: 'Alvdal',
    summary: 'Log cabin by the river, with a fishing licence in the price.',
    description:
      'Trout, grayling and quiet. The river bends around the cabin on three sides, and there is a fire pit on the beach.',
    guests: 6,
    bedrooms: 2,
    altitude: 510,
    price_per_night: 980,
    amenities: ['Electricity', 'Fishing', 'Fire pit', 'Rowing boat'],
  },
  {
    slug: 'toppstua',
    name: 'Toppstua',
    region: 'Sunnmøre',
    summary: 'Modern cabin by the summit trail, with a hot tub.',
    description:
      'Ski from the summit to the hot tub. The cabin is new, warm and has beds for two families. The trail up starts behind the wood shed.',
    guests: 9,
    bedrooms: 4,
    altitude: 690,
    price_per_night: 2890,
    amenities: ['Electricity', 'Hot tub', 'Dishwasher', 'Wi-Fi', 'Car charger'],
  },
];

const reviews = [
  [
    'Will be back',
    'Quiet, warm and clean. The children did not ask for their phones once.',
    5,
  ],
  [
    'What a view',
    'We had planned a long trip on Saturday, but stayed on the terrace instead.',
    5,
  ],
  [
    'Simple, as it should be',
    'Not much luxury, but good beds and enough wood. Bring good slippers.',
    4,
  ],
  [
    'Nice, but steep',
    'Lovely place. The path is steeper than we thought, so pack light.',
    3,
  ],
] as const;

/**
 * Fill an empty database with cabins, some old stays with reviews and a few
 * coming ones. Log in as `ola@example.com` with the password `password`.
 */
export async function seed() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('The demo users have a password that everybody knows');
  }

  return postgres.transaction(async () => {
    const { count } = await postgres.get<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM cabins`,
    );
    if (count > 0) {
      throw new Error('The database has cabins already');
    }

    const users: User[] = [];

    for (const [name, email] of [
      ['Ola Nordmann', 'ola@example.com'],
      ['Kari Nordmann', 'kari@example.com'],
      ['Ingrid Bakke', 'ingrid@example.com'],
      ['Per Lien', 'per@example.com'],
      ['Ada Admin', 'admin@example.com'],
    ] as const) {
      users.push(
        await createUser({
          name,
          email,
          password: 'password',
          isEmailVerified: true,
        }),
      );
    }
    await postgres.query(
      sql`UPDATE users SET is_superuser = true WHERE email = 'admin@example.com'`,
    );

    const rows = await postgres.all<{
      id: string;
      price_per_night: number;
    }>(sql`
      INSERT INTO cabins ${sql.spreadInsert(cabins)}
      RETURNING id, price_per_night
    `);

    for (const [index, cabin] of rows.entries()) {
      const book = (userIndex: number, startsIn: number, nights: number) => {
        const checkIn = addDays(today(), startsIn);
        const checkOut = addDays(checkIn, nights);
        return postgres.get<
          Pick<DB['bookings'], 'id' | 'user_id' | 'check_out'>
        >(sql`
          INSERT INTO bookings ${sql.spreadInsert({
            cabin_id: cabin.id,
            user_id: users[userIndex]!.id,
            check_in: checkIn,
            check_out: checkOut,
            guests: 2,
            total_price: calculatePrice({
              pricePerNight: cabin.price_per_night,
              checkIn,
              checkOut,
              isMember: false,
            }).total,
          })}
          RETURNING id, user_id, check_out
        `);
      };

      for (let i = 0; i < 1 + (index % 3); i++) {
        const stay = await book((index + i) % 4, -(14 + i * 21 + index), 3);
        const [title, content, rating] = reviews[(index + i) % reviews.length]!;
        await postgres.query(sql`
          INSERT INTO reviews ${sql.spreadInsert({
            cabin_id: cabin.id,
            booking_id: stay.id,
            user_id: stay.user_id,
            rating,
            title,
            content,
            created_at: stay.check_out,
          })}
        `);
      }

      await book(1 + (index % 3), 4 + index, 3);
      if (index % 4 === 0) {
        await book(0, 16 + index, 4);
      }
    }

    // A stay without a review, so there is something to review.
    await postgres.query(sql`
      DELETE FROM reviews
      WHERE id = (
        SELECT reviews.id FROM reviews
        JOIN users ON users.id = reviews.user_id
        WHERE users.email = 'ola@example.com'
        ORDER BY reviews.id LIMIT 1
      )
    `);

    return { cabins: rows.length, users: users.length };
  });
}
