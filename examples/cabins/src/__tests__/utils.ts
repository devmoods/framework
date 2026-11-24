import { randomUUID } from 'node:crypto';

import { sql } from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';
import { createUser, type User } from '../api/users.js';
import { addDays, today } from '../shared/dates.js';

export const inDays = (days: number) => addDays(today(), days);

/**
 * A browser talking to a running app. The app calls its own API when it
 * renders a page, so it must know the port.
 */
export async function createApp() {
  const app = await createServer();
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  vi.stubEnv('API_URL', `http://localhost:${app.port}`);

  onTestFinished(async () => {
    vi.unstubAllEnvs();
    app.server.closeAllConnections();
    await app.stop();
  });

  return {
    /** A new visitor, who may log in. */
    async visit(user?: User) {
      const client = await createTestClient(app.server);
      const { jsonData } = await client.get<{ token: string }>('/csrf');
      const headers = { 'X-CSRF-Token': jsonData!.token };
      const send = (method: 'post' | 'delete', path: string, body?: unknown) =>
        client[method](path, {
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      if (user) {
        await send('post', '/api/v1/auth/login', {
          email: user.email,
          password: 'password',
        });
      }
      return {
        get: <T>(path: string) => client.get<T>(path),
        page: async (path: string) => {
          const response = await client.get(path, {
            json: false,
            headers: { Accept: 'text/html' },
          });
          return { response, html: await response.text() };
        },
        post: (path: string, body?: unknown) => send('post', path, body),
        delete: (path: string) => send('delete', path),
      };
    },
  };
}

export function createTestUser(name = 'Test User') {
  return createUser({
    name,
    email: `${randomUUID()}@example.com`,
    password: 'password',
    isEmailVerified: true,
  });
}

export function createCabin(overrides: Record<string, unknown> = {}) {
  return postgres.get<{ id: string; slug: string }>(sql`
    INSERT INTO cabins ${sql.spreadInsert({
      slug: `cabin-${randomUUID()}`,
      name: 'Testbu',
      region: 'Testheimen',
      summary: 'A cabin for tests',
      description: 'It only exists in tests.',
      guests: 4,
      bedrooms: 2,
      altitude: 900,
      price_per_night: 1000,
      amenities: ['Wood stove'],
      ...overrides,
    })}
    RETURNING id, slug
  `);
}

/** Skips the rules of the API, so it can be in the past. */
export function createBooking(
  cabinId: string,
  userId: string,
  checkIn: string,
  checkOut: string,
) {
  return postgres.get<{ id: string }>(sql`
    INSERT INTO bookings ${sql.spreadInsert({
      cabin_id: cabinId,
      user_id: userId,
      check_in: checkIn,
      check_out: checkOut,
      guests: 2,
      total_price: 1000,
    })}
    RETURNING id
  `);
}
