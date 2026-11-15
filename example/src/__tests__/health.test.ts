import { createTestClient } from '@devmoods/express-extras/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createServer } from '../api/index.js';
import { pingJob } from '../api/jobs.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    pingJob: { ...original.pingJob, delay: vi.fn() },
  };
});

const delay = vi.mocked(pingJob.delay);

beforeEach(() => {
  delay.mockReset();
  delay.mockImplementation(async () => crypto.randomUUID());
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createHealthClient() {
  const server = await createServer();
  // No retries, so a 503 comes back as it is.
  const client = await createTestClient(server, {
    retryOn: () => () => false,
  });
  return async (path: string) => (await client.get(path)).status;
}

// /health is public. Without a limit, every request adds a job to the queue.
test('GET /health adds at most one ping job per interval', async () => {
  const get = await createHealthClient();

  const paths = Array.from({ length: 5 }, () => [
    '/health',
    '/health/live',
    '/health/ready',
    '/health?type=live',
  ]).flat();
  expect(new Set(await Promise.all(paths.map(get)))).toEqual(new Set([200]));
  expect(delay).toHaveBeenCalledTimes(1);

  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
  expect(await get('/health')).toBe(200);
  expect(await get('/health')).toBe(200);
  expect(delay).toHaveBeenCalledTimes(2);
});

test('GET /health fails when the ping fails, and the next request tries again', async () => {
  const get = await createHealthClient();

  delay.mockRejectedValueOnce(new Error('queue is down'));
  expect(await get('/health')).toBe(503);
  expect(await get('/health')).toBe(200);
  expect(await get('/health')).toBe(200);
  expect(delay).toHaveBeenCalledTimes(2);
});

test('GET /health keeps a newer ping when an older one fails late', async () => {
  const get = await createHealthClient();

  const slow = Promise.withResolvers<never>();
  delay.mockReturnValueOnce(slow.promise);
  const first = get('/health');
  await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(1));

  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
  expect(await get('/health')).toBe(200);
  expect(delay).toHaveBeenCalledTimes(2);

  slow.reject(new Error('queue is down'));
  expect(await first).toBe(503);
  expect(await get('/health')).toBe(200);
  expect(delay).toHaveBeenCalledTimes(2);
});
