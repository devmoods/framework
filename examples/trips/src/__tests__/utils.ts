import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import { sql } from '@devmoods/express-extras';
import {
  createTestClient,
  runPostgresJobs,
} from '@devmoods/express-extras/vitest';
import {
  type PushResponse,
  type ServerOperation,
} from '@devmoods/sync-engine/server';

import { auth } from '../api/auth.js';
import { app } from '../api/index.js';
import * as appJobs from '../api/jobs.js';
import { email, postgres } from '../api/setup.js';
import { getOrCreateUserByEmail, type User } from '../api/users.js';

export async function createUser(name = 'Test User') {
  const user = (await getOrCreateUserByEmail(`${randomUUID()}@example.com`))!;
  await postgres.query(
    sql`UPDATE users SET name = ${name} WHERE id = ${user.id}`,
  );
  return { ...user, name };
}

/**
 * Runs the jobs the test added since the last call, and returns the emails
 * they sent. A job from a transaction that was rolled back sends nothing.
 */
export async function takeEmails() {
  const send = vi.spyOn(email, 'send').mockResolvedValue();
  await runPostgresJobs(postgres, { jobs: Object.values(appJobs) });

  const emails = send.mock.calls.map(([sent]) => sent);
  send.mockRestore();
  return emails;
}

/**
 * One request at a time: they share the transaction of the test. The sync
 * client sends by itself too, a moment after an edit.
 */
let lastRequest: Promise<unknown> = Promise.resolve();

function inTurn<T>(request: () => Promise<T>): Promise<T> {
  const result = lastRequest.then(request);
  lastRequest = result.catch(() => {});
  return result;
}

export async function createApp() {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const { port } = server.address() as AddressInfo;

  return {
    url: `http://localhost:${port}`,
    /** A new device, with or without somebody logged in. */
    async open(user?: User) {
      const client = await createTestClient(server, {
        retryOn: () => () => false,
      });
      const { jsonData } = await client.get<{ token: string }>('/api/v1/csrf');
      const headers: Record<string, string> = {
        'X-CSRF-Token': jsonData!.token,
      };
      if (user) {
        const { token } = await auth.createSession(user);
        headers['Authorization'] = `Bearer ${token}`;
      }
      const send =
        (method: 'get' | 'post' | 'put' | 'delete') =>
        <T>(path: string, body?: unknown, extra: Record<string, string> = {}) =>
          inTurn(() =>
            client[method]<T>(path, {
              headers: { ...headers, ...extra },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          );
      const post = send('post');
      return {
        get: send('get'),
        post,
        put: send('put'),
        delete: send('delete'),
        /** Sends changes like the sync client does. */
        push: (tripId: string, ...operations: ServerOperation[]) =>
          post<PushResponse>(
            `/api/v1/sync/${tripId}`,
            operations.map((operation) => ({
              operationId: randomUUID(),
              ...operation,
            })),
          ),
        /** For the sync client, with the cookies and headers of the device. */
        fetch: ((url, init) =>
          inTurn(() => {
            const merged = new Headers(init?.headers);

            for (const [key, value] of Object.entries(headers)) {
              merged.set(key, value);
            }
            return client.fetch(String(url), {
              ...init,
              headers: merged,
            });
          })) satisfies typeof fetch,
      };
    },
  };
}

export type Device = Awaited<
  ReturnType<Awaited<ReturnType<typeof createApp>>['open']>
>;

export const insertTrip = (id: string, name = 'Test trip') => ({
  entity: 'trips',
  id,
  op: 'insert' as const,
  data: { name, destination: '', startsOn: null, endsOn: null },
});

export const insertItem = (id: string, data: Record<string, unknown> = {}) => ({
  entity: 'items',
  id,
  op: 'insert' as const,
  data: {
    name: 'Rope',
    category: 'Safety',
    quantity: 1,
    assigneeId: null,
    packed: false,
    ...data,
  },
});

export async function createTrip(device: Device) {
  const tripId = randomUUID();
  await device.push(tripId, insertTrip(tripId));
  return tripId;
}

export async function join(owner: Device, tripId: string, device: Device) {
  const { jsonData } = await owner.post<{ url: string }>(
    `/api/v1/trips/${tripId}/invites`,
  );
  const token = jsonData!.url.split('/').at(-1)!;
  return device.post(`/api/v1/invites/${token}/accept`);
}

export function stubLocalStorage() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  } satisfies Storage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}
