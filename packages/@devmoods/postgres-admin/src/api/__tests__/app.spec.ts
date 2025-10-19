import path from 'node:path';

import {
  after,
  before,
  createPostgres,
  errorHandler,
  impress,
} from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';

import { admin } from '../../index.js';

test('app integration', async () => {
  const postgres = createPostgres();
  const app = impress();
  app.use(before());

  app.use(
    '/admin',
    admin({ postgres, indexHtml: path.resolve('./_index.html') }),
  );

  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.get('/admin');

  await expect(response.text()).resolves.toContain(
    '<meta name="x-basename" content="admin" />',
  );

  await expect(client.get('/admin/api/tables')).resolves.toMatchResponse(
    200,
    expect.objectContaining({
      databaseName: expect.any(String),
    }),
  );
});
