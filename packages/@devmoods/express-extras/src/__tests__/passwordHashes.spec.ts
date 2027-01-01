import type * as Auth from '../auth.js';

const argon2 = vi.hoisted(() => ({ hash: vi.fn(), verify: vi.fn() }));

vi.mock('argon2', () => ({ default: argon2 }));

/** Hashes that stay open until the test ends them. */
const holdHashes = () => {
  const open: PromiseWithResolvers<string>[] = [];

  argon2.hash.mockImplementation(() => {
    const hash = Promise.withResolvers<string>();
    open.push(hash);
    return hash.promise;
  });
  return open;
};

const importWithThreads = async (
  threads: string | undefined,
): Promise<typeof Auth> => {
  vi.stubEnv('UV_THREADPOOL_SIZE', threads);
  vi.resetModules();
  return import('../auth.js');
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test.each([
  [undefined, 3],
  ['8', 7],
  ['1', 1],
])(
  'with UV_THREADPOOL_SIZE %s, %i passwords are hashed at once',
  async (threads, max) => {
    const { hashPassword } = await importWithThreads(threads);
    const open = holdHashes();

    const hashes = Array.from({ length: max + 2 }, (_, index) =>
      hashPassword(`password-${index}`),
    );

    await vi.waitFor(() => expect(open).toHaveLength(max));

    // One that ends lets one more start, in the order of the calls
    open[0]!.resolve('first');

    await expect(hashes[0]).resolves.toBe('first');

    await vi.waitFor(() => expect(open).toHaveLength(max + 1));

    expect(argon2.hash).toHaveBeenLastCalledWith(`password-${max}`);

    open[1 % max]!.resolve('hash');
    open[max]!.resolve('hash');
    await vi.waitFor(() => expect(open).toHaveLength(max + 2));
    for (const hash of open) {
      hash.resolve('hash');
    }

    await expect(Promise.all(hashes)).resolves.toHaveLength(max + 2);
  },
);

test('a hash that fails gives its place to the next one', async () => {
  const { checkIfPasswordsMatch, hashPassword } = await importWithThreads('2');
  const open = holdHashes();
  argon2.verify.mockRejectedValue(new Error('broken hash'));

  const failed = checkIfPasswordsMatch('$argon2id$broken', 'password');
  const waiting = hashPassword('password');

  await expect(failed).rejects.toThrow('broken hash');

  await vi.waitFor(() => expect(open).toHaveLength(1));
  open[0]!.resolve('hash');

  await expect(waiting).resolves.toBe('hash');

  // Nothing waits now, so the next one starts at once
  const next = hashPassword('password');
  await vi.waitFor(() => expect(open).toHaveLength(2));
  open[1]!.resolve('next');

  await expect(next).resolves.toBe('next');
});
