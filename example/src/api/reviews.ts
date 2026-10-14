import { createRouter, respond, sql } from '@devmoods/express-extras';
import { snakeToCamelCase } from '@devmoods/fetch';
import { type } from 'arktype';

import { auth } from './auth.js';
import { postSlackMessageJob } from './jobs.js';
import { eventStream, postgres } from './setup.js';

import { type DB } from '../types/db.gen.js';

export const router = createRouter();

const reviewInput = type({
  title: 'string>=3',
  content: 'string>=3',
});

const review = type({
  id: 'string',
  title: 'string|null',
  content: 'string|null',
});

router.get(
  '/',
  {
    response: review.array(),
    query: type({
      limit: 'string.numeric?',
    }),
  },
  async ({ query }) => {
    const limit = Number(query.limit ?? '10');

    const reviews = await postgres.all<
      Pick<DB['reviews'], 'id' | 'title' | 'content'>
    >(sql`
      SELECT id, title, content
      FROM reviews
      ORDER BY id DESC
      LIMIT ${limit}
    `);

    return reviews.map(snakeToCamelCase);
  },
);

router.post(
  '/',
  {
    request: reviewInput,
    response: review,
  },
  async ({ body }) => {
    const { title, content } = body;
    const user = auth.useCurrentUser();
    const row = await postgres.transaction(async () => {
      const result = await postgres.get<
        Pick<DB['reviews'], 'id' | 'title' | 'content'>
      >(sql`
        INSERT INTO reviews ${sql.spreadInsert({
          title,
          content,
          user_id: user?.id,
        })}
        RETURNING id, title, content
      `);

      return result;
    });

    await postSlackMessageJob.delay({
      message: `New review created with title ${title}`,
    });

    await eventStream.publish('reviews', { type: 'reviewsUpdated' });
    return respond(201, snakeToCamelCase(row));
  },
);

router.put(
  '/:id',
  {
    request: reviewInput,
    response: review,
  },
  async ({ body, params }) => {
    const { title, content } = body;
    const id = params.id;

    const row = await postgres.transaction(async () => {
      const result = await postgres.get<
        Pick<DB['reviews'], 'id' | 'title' | 'content'>
      >(sql`
        UPDATE reviews SET ${sql.spreadUpdate({ title, content })}
        WHERE id = ${id}
        RETURNING id, title, content
      `);

      return result;
    });

    await eventStream.publish('reviews', { type: 'reviewsUpdated' });
    return respond(200, snakeToCamelCase(row));
  },
);

router.delete('/:id', {}, async ({ params }) => {
  await postgres.transaction(async () => {
    await postgres.query(sql`DELETE FROM reviews WHERE id = ${params.id}`);
  });

  await eventStream.publish('reviews', { type: 'reviewsUpdated' });
  return 204;
});
