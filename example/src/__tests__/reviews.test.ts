import { createTransactionWrapper } from '@devmoods/express-extras/vitest';
import request from 'supertest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';

const wrapTransaction = createTransactionWrapper(postgres);

test(
  'POST /api/v1/reviews',
  wrapTransaction(async () => {
    const { app } = await createServer();

    const agent = request.agent(app);

    let response = await agent.get('/csrf');
    const csrfToken = response.body.token;

    response = await agent
      .post('/api/v1/reviews')
      .set('X-CSRF-Token', csrfToken)
      .send({
        title: 'Hello World',
        content: 'This is great',
      });

    expect(response).toMatchResponse(201, {
      id: expect.any(String),
      title: 'Hello World',
      content: 'This is great',
    });

    response = await agent.post('/api/v1/reviews').send({
      title: 'Hello World',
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
  wrapTransaction(async () => {
    const { app } = await createServer();

    const response = await request(app).get('/api/v1/reviews');

    expect(response).toMatchResponse(200, []);
  }),
);
