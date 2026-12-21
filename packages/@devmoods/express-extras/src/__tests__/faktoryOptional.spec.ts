import { type FaktoryControl } from 'faktory-worker';

import type * as ImportOptional from '../importOptional.js';

// faktory-worker is an optional peer dependency. These tests load
// ../faktory.js as if it is not installed, or with a fake.
const importFaktory = async (module: { create: unknown } | 'not installed') => {
  vi.resetModules();
  vi.doMock('../importOptional.js', async (importOriginal) => {
    const { importOptional } = await importOriginal<typeof ImportOptional>();
    return {
      importOptional: (
        name: string,
        _load: unknown,
        usedFor: string,
        options?: { dev?: boolean },
      ) =>
        importOptional(
          name,
          async () => {
            if (module === 'not installed') {
              throw Object.assign(
                new Error(`Cannot find package '${name}' imported from /app`),
                { code: 'ERR_MODULE_NOT_FOUND' },
              );
            }
            return module;
          },
          usedFor,
          options,
        ),
    };
  });
  return import('../faktory.js');
};

afterEach(() => {
  vi.doUnmock('../importOptional.js');
  vi.resetModules();
});

const missing =
  'FaktoryJobBackend needs the package "faktory-worker", but it is not installed. Add it to your app: pnpm add faktory-worker';

test('a job on a FaktoryJobBackend says to install faktory-worker', async () => {
  const { createJobs, FaktoryJobBackend } =
    await importFaktory('not installed');
  const backend = new FaktoryJobBackend({ keepAliveMs: 0 });
  const jobs = createJobs({ queues: ['test'], backend });
  const ping = jobs.job(async function ping() {});

  await expect(ping.delay(undefined)).rejects.toThrow(missing);
  // The next job tries again.
  await expect(ping.delay(undefined)).rejects.toThrow(missing);

  await backend.close();
});

test('a Faktory worker says to install faktory-worker on start(), and adds no signal listeners', async () => {
  const { createFaktoryWorker } = await importFaktory('not installed');
  const sigtermBefore = process.listenerCount('SIGTERM');
  const worker = createFaktoryWorker({ queues: ['test'], jobs: [] });

  await expect(worker.start()).rejects.toThrow(missing);
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  // The next start() tries again.
  await expect(worker.start()).rejects.toThrow(missing);
  await expect(worker.stop()).resolves.toBeUndefined();

  // stop() while the load fails.
  const starting = worker.start();

  await expect(worker.stop()).resolves.toBeUndefined();
  await expect(starting).rejects.toThrow(missing);
});

test('a Faktory worker loads faktory-worker on start(), not when it is made', async () => {
  const register = vi.fn();
  const use = vi.fn();
  const work = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn(
    () => ({ register, use, work, stop }) as unknown as FaktoryControl,
  );
  const { createFaktoryWorker, createJobs } = await importFaktory({ create });
  const jobs = createJobs({ queues: ['test'] });
  const ping = jobs.job(async function ping() {});
  const worker = createFaktoryWorker({ queues: ['test'], jobs: [ping] });

  // stop() before start() has nothing to stop.
  await worker.stop();

  expect(create).not.toHaveBeenCalled();

  await worker.start();
  await worker.start();

  expect(create).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledWith('ping', expect.any(Function));
  expect(work).toHaveBeenCalledTimes(2);

  await worker.stop();

  expect(stop).toHaveBeenCalledTimes(1);
});

test('a Faktory worker that is stopped while faktory-worker loads does not start', async () => {
  const sigtermBefore = process.listenerCount('SIGTERM');
  const work = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const create = () =>
    ({
      register: vi.fn(),
      use: vi.fn(),
      work,
      stop,
    }) as unknown as FaktoryControl;
  const { createFaktoryWorker } = await importFaktory({ create });
  const worker = createFaktoryWorker({ queues: ['test'], jobs: [] });

  const starting = worker.start();
  await worker.stop();
  await starting;

  expect(work).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
});
