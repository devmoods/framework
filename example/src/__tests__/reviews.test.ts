import { createTestClient } from '@devmoods/express-extras/vitest';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';

const isolate = testIsolation(postgres);

test(
  'POST /api/v1/reviews',
  isolate.transaction(async () => {
    const { app } = await createServer();
    const client = await createTestClient(app);

    let response = await client.get('/csrf');
    const csrfToken = (response.jsonData as any)?.token;

    response = await client.post('/api/v1/reviews', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        title: 'Hello World',
        content: 'This is great',
      }),
    });

    expect(response).toMatchResponse(201, {
      id: expect.any(String),
      title: 'Hello World',
      content: 'This is great',
    });

    response = await client.post('/api/v1/reviews', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        title: 'Hello World',
      }),
    });

    expect(response).toMatchResponse(400, {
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
    const { app } = await createServer();
    const client = await createTestClient(app);

    const response = await client.get('/api/v1/reviews');

    expect(response).toMatchResponse(200, []);
  }),
);
