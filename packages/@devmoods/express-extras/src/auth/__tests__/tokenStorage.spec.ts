import { MemoryTokenStorage } from '../tokenStorage.js';

test('MemoryTokenStorage expires tokens in seconds', async () => {
  vi.useFakeTimers();

  try {
    const storage = new MemoryTokenStorage();
    await storage.set('token', 'user', 1);

    vi.advanceTimersByTime(999);
    await expect(storage.get('token')).resolves.toEqual('user');

    vi.advanceTimersByTime(1);
    await expect(storage.get('token')).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
