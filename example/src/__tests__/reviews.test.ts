import { createTestClient } from '@devmoods/express-extras/vitest';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';

const isolate = testIsolation(postgres);

test(
  'POST /api/v1/reviews',
  isolate.transaction(async () => {
    const server = await createServer();
    const client = await createTestClient(server);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    const postReviewsResponse = await client.post('/api/v1/reviews', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        title: 'Hello World',
        content: 'This is great',
      }),
    });

    await expect(postReviewsResponse).toMatchResponse(201, {
      id: expect.any(String),
      title: 'Hello World',
      content: 'This is great',
    });

    const postReviewsResponseInvalid = await client.post('/api/v1/reviews', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        title: 'Hello World',
      }),
    });

    await expect(postReviewsResponseInvalid).toMatchResponse(400, {
      detail: 'Invalid Params',
      reason: {
        body: {
          content: ['content must be a string (was missing)'],
        },
      },
      status: 400,
      title: 'Bad Request',
      type: '/api/problems/bad-request',
    });
  }),
);

test(
  'GET /api/v1/reviews',
  isolate.transaction(async () => {
    const server = await createServer();
    const client = await createTestClient(server);

    const response = await client.get('/api/v1/reviews');

    await expect(response).toMatchResponse(200, []);
  }),
);
