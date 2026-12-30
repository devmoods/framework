import { config } from '@devmoods/config';
import { impress } from '@devmoods/express-extras';

vi.mock(import('@devmoods/express-extras'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, impress: vi.fn(original.impress) };
});

test('Loading the config and routes leaves Sentry for shutdown', async () => {
  // The test setup has already loaded the config.
  vi.resetModules();
  const loaded = vi.fn();
  const closeSentry = vi.fn<() => Promise<void>>();

  vi.doMock(import('@devmoods/sentry'), async (importOriginal) => {
    loaded();
    return { ...(await importOriginal()), closeSentry };
  });
  onTestFinished(() => vi.doUnmock('@devmoods/sentry'));

  await import('../config.js');
  await import('../api/index.js');

  expect(loaded).not.toHaveBeenCalled();

  const [options] = vi.mocked(impress).mock.calls[0]!;
  const sentry = options?.resources?.[0];
  const failure = new Error('Sentry could not flush');
  closeSentry.mockRejectedValueOnce(failure);

  await expect(sentry?.afterShutdown?.()).rejects.toBe(failure);

  const { sentryConfig } = await import('@devmoods/sentry');

  for (const [key, setting] of Object.entries(sentryConfig)) {
    expect(config).toHaveProperty(key, setting.parse(process.env[key]));
  }
});
