/**
 * Races in auth: many calls at once against a token storage, in an order a
 * fast-check scheduler picks. Each read and write of the storage is a task for
 * the scheduler, and so is the start of each call. So a seed gives the same
 * run each time, and the runs cover orders no test writes by hand.
 */
import * as fc from 'fast-check';

import {
  createAccessToken,
  createAuth,
  MemoryTokenStorage,
  TokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';
import { InvalidToken } from '../errors.js';

interface User {
  id: string;
}

const users: User[] = [{ id: '1' }, { id: '2' }];

/**
 * A `MemoryTokenStorage` where each call waits for the scheduler. It runs
 * when the scheduler lets it, with no await in it, like one Redis command.
 */
class ScheduledTokenStorage extends TokenStorage {
  #storage = new MemoryTokenStorage();
  #scheduler: fc.Scheduler;
  /** The key of each `get()` that ran */
  reads: string[] = [];

  constructor(scheduler: fc.Scheduler) {
    super();
    this.#scheduler = scheduler;
  }

  #run<T>(name: string, run: () => Promise<T>) {
    return this.#scheduler.schedule(Promise.resolve(), name).then(run);
  }

  set(token: string, value: string, expiresInSeconds: number) {
    return this.#run('set', () =>
      this.#storage.set(token, value, expiresInSeconds),
    );
  }

  add(token: string, value: string, expiresInSeconds: number) {
    return this.#run('add', () =>
      this.#storage.add(token, value, expiresInSeconds),
    );
  }

  get(token: string) {
    return this.#run('get', () => {
      this.reads.push(token);
      return this.#storage.get(token);
    });
  }

  invalidate(token: string) {
    return this.#run('invalidate', () => this.#storage.invalidate(token));
  }

  compareAndSwap(token: string, expected: string, value: string | null) {
    return this.#run('compareAndSwap', () =>
      this.#storage.compareAndSwap(token, expected, value),
    );
  }

  touch(token: string, expiresInSeconds: number) {
    return this.#run('touch', () =>
      this.#storage.touch(token, expiresInSeconds),
    );
  }

  /** Read without the scheduler, to check the state after a run. */
  peek(token: string) {
    return this.#storage.get(token);
  }
}

/**
 * jose signs and verifies with WebCrypto, which answers from a thread. Run
 * those calls one at a time, in the order they are made, so they answer in
 * the same order each time. Returns a function that waits until they have
 * answered, and the code has run until it waits for the scheduler again.
 */
function orderWebCrypto() {
  const subtle = globalThis.crypto.subtle as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const inflight = new Set<Promise<unknown>>();
  let last: Promise<unknown> = Promise.resolve();

  for (const name of ['importKey', 'sign', 'verify']) {
    const original = subtle[name];
    const ordered = (...args: unknown[]) => {
      const result = last.then(() => original.apply(subtle, args));
      const done = result.catch(() => {});
      last = done;
      inflight.add(done);
      void done.then(() => inflight.delete(done));
      return result;
    };
    subtle[name] = ordered;
    onTestFinished(() => {
      subtle[name] = original;
    });
  }

  return async function settle() {
    do {
      await Promise.all([...inflight]);
      await new Promise((resolve) => setImmediate(resolve));
    } while (inflight.size);
  };
}

/** Let the scheduler run every task, one at a time, until none is left. */
async function runAll(scheduler: fc.Scheduler, settle: () => Promise<void>) {
  await settle();
  for (let count = 0; scheduler.count() > 0; count++) {
    if (count === 5000) {
      throw new Error('Still busy after 5000 tasks');
    }
    await scheduler.waitNext(1);
    await settle();
  }
}

/** Logical time: a call takes a tick when it starts and when it ends. */
function createClock() {
  let now = 0;
  return () => ++now;
}

/** A rejection must be an `InvalidToken`, anything else fails the test. */
const unlessInvalid = (error: unknown) => {
  if (error instanceof InvalidToken) {
    return null;
  }
  throw error;
};

/**
 * Whether the calls give the same answers as when they run one at a time, in
 * an order that keeps a call that ended before another started before it.
 */
function isLinearizable<State, Call, Answer>(
  calls: { call: Call; start: number; end: number; answer: Answer }[],
  initial: State,
  step: (state: State, call: Call) => [State, Answer],
  isFinal: (state: State) => boolean,
) {
  const search = (state: State, left: number[]): boolean => {
    if (left.length === 0) {
      return isFinal(state);
    }
    return left.some((i) => {
      if (left.some((j) => calls[j].end < calls[i].start)) {
        return false;
      }
      const [next, answer] = step(state, calls[i].call);
      return (
        answer === calls[i].answer &&
        search(
          next,
          left.filter((j) => j !== i),
        )
      );
    });
  };
  return search(
    initial,
    calls.map((_, i) => i),
  );
}

const userArb = fc.constantFrom(0, 1);
const pickArb = fc.nat({ max: 20 });

type SessionCommand =
  | { kind: 'createSession'; user: number }
  | { kind: 'me'; pick: number }
  | { kind: 'refresh'; pick: number }
  | { kind: 'logout'; pick: number }
  | { kind: 'forge'; pick: number; as: number; how: 'secret' | 'payload' }
  | { kind: 'endSession'; pick: number; as: number }
  | { kind: 'endSessions'; user: number }
  | { kind: 'endOtherSessions'; pick: number };

const sessionCommandArb: fc.Arbitrary<SessionCommand> = fc.oneof(
  fc.record({ kind: fc.constant('createSession' as const), user: userArb }),
  {
    arbitrary: fc.record({ kind: fc.constant('me' as const), pick: pickArb }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('refresh' as const),
      pick: pickArb,
    }),
    weight: 2,
  },
  fc.record({ kind: fc.constant('logout' as const), pick: pickArb }),
  fc.record({
    kind: fc.constant('forge' as const),
    pick: pickArb,
    as: userArb,
    how: fc.constantFrom('secret' as const, 'payload' as const),
  }),
  fc.record({
    kind: fc.constant('endSession' as const),
    pick: pickArb,
    as: userArb,
  }),
  fc.record({ kind: fc.constant('endSessions' as const), user: userArb }),
  fc.record({ kind: fc.constant('endOtherSessions' as const), pick: pickArb }),
);

interface Session {
  id: string;
  user: number;
  /** When `createSession()` started and ended */
  start: number;
  end: number;
}

interface Span {
  start: number;
  end: number;
}

/** A token with a payload from somebody else, but the same signature. */
const withPayload = (token: string, change: Record<string, unknown>) => {
  const [header, payload, signature] = token.split('.');
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const changed = Buffer.from(JSON.stringify({ ...decoded, ...change }));
  return `${header}.${changed.toString('base64url')}.${signature}`;
};

const bearer = (token: string) => ({
  headers: { Authorization: `Bearer ${token}` },
});

test('sessions end when they should, and only then', async () => {
  const settle = orderWebCrypto();

  await fc.assert(
    fc.property(
      fc.scheduler(),
      fc.array(sessionCommandArb, { minLength: 1, maxLength: 10 }),
      async (scheduler, commands) => {
        const tokenStorage = new ScheduledTokenStorage(scheduler);
        const auth = createAuth<User>({
          getUserById: async (id) => users.find((user) => user.id === id)!,
          filterUser: ({ id }) => ({ id }),
          tokenStorage,
          providers: [],
        });
        const app = impress();
        app.use(before({ auth }));
        app.use('/auth', auth.createRouter());
        app.use(after());
        app.use(errorHandler());

        const tick = createClock();
        const tokens: { token: string; session: Session }[] = [];
        /** Calls that the session of the token passed */
        const accepted: (Span & { session: Session })[] = [];
        /** Calls that the session of the token did not pass */
        const refused: (Span & { session: Session })[] = [];
        const forged: (Span & { status: number })[] = [];
        /** `except` is the session that was kept */
        const ended: (Span & { user: number; except?: Session })[] = [];
        /** Also the sessions that `endSession()` ended */
        const loggedOut: (Span & { session: Session })[] = [];

        const createSession = async (user: number) => {
          const start = tick();
          const { token, sessionId } = await auth.createSession(users[user]);
          tokens.push({
            token,
            session: { id: sessionId, user, start, end: tick() },
          });
        };

        const send = async (command: SessionCommand) => {
          if (command.kind === 'createSession') {
            return createSession(command.user);
          }
          if (command.kind === 'endSessions') {
            const start = tick();
            await auth.endSessions(users[command.user].id);
            ended.push({ user: command.user, start, end: tick() });
            return;
          }

          const { token, session } = tokens[command.pick % tokens.length];
          if (command.kind === 'endOtherSessions') {
            const { user, id } = session;
            const start = tick();
            await auth.endSessions(users[user].id, { except: id });
            ended.push({ user, except: session, start, end: tick() });
            return;
          }
          if (command.kind === 'endSession') {
            const start = tick();
            const { id } = users[command.as];
            const hasEnded = await auth.endSession(id, session.id);
            if (command.as === session.user) {
              loggedOut.push({ session, start, end: tick() });
            } else {
              expect(hasEnded).toBe(false);
            }
            return;
          }
          const client = await createTestClient(app);
          const start = tick();
          if (command.kind === 'forge') {
            const uid = users[command.as].id;
            const sid = JSON.parse(
              Buffer.from(token.split('.')[1], 'base64url').toString(),
            ).sid;
            const forgedToken =
              command.how === 'secret'
                ? (await createAccessToken({ uid, sid }, '1', 'not-the-secret'))
                    .token
                : withPayload(token, { uid, se: 'forged' });
            const response = await client.get('/auth/me', bearer(forgedToken));
            forged.push({ start, end: tick(), status: response.status });
            return;
          }
          if (command.kind === 'logout') {
            await client.post('/auth/logout', bearer(token));
            loggedOut.push({ session, start, end: tick() });
            return;
          }
          if (command.kind === 'me') {
            const response = await client.get('/auth/me', bearer(token));

            expect([200, 401]).toContain(response.status);

            const list = response.status === 200 ? accepted : refused;
            list.push({ session, start, end: tick() });
            return;
          }
          const response = await client.post<{ token: string | null }>(
            '/auth/token/refresh',
            bearer(token),
          );
          const end = tick();
          const rotated = response.jsonData!.token;
          if (rotated === null) {
            refused.push({ session, start, end });
          } else {
            accepted.push({ session, start, end });
            tokens.push({ token: rotated, session });
          }
        };

        // A session for each user to start with
        const first = Promise.all(users.map((_, user) => createSession(user)));
        await runAll(scheduler, settle);
        await first;

        // Each call starts when the scheduler lets it
        let failure: unknown = null;
        let done = 0;

        for (const command of commands) {
          void scheduler
            .schedule(Promise.resolve(), `start ${command.kind}`)
            .then(() => send(command))
            .catch((error: unknown) => {
              failure ??= error;
            })
            .finally(() => done++);
        }
        await runAll(scheduler, settle);
        if (failure) {
          throw failure;
        }

        expect(done).toBe(commands.length);

        for (const call of accepted) {
          const { session } = call;

          // Not when `endSessions()` started after the session was there and
          // ended before the call started, or the session was logged out
          expect(
            ended.some(
              (e) =>
                e.user === session.user &&
                e.except !== session &&
                session.end < e.start &&
                e.end < call.start,
            ),
          ).toBe(false);
          expect(
            loggedOut.some((l) => l.session === session && l.end < call.start),
          ).toBe(false);
        }

        for (const call of refused) {
          const { session } = call;
          // Only when something might have ended the session before the call
          // ended. `endSessions()` that ran while the session started may end
          // it or not.
          const mightBeEnded =
            ended.some(
              (e) =>
                e.user === session.user &&
                e.except !== session &&
                e.end > session.start &&
                e.start < call.end,
            ) ||
            loggedOut.some((l) => l.session === session && l.start < call.end);

          expect(mightBeEnded).toBe(true);
        }

        // A forged token never works, and the precision check above shows it
        // never ends somebody else's session either.
        for (const call of forged) {
          expect(call.status).toBe(401);
        }

        // When all is done, the sessions that work are the ones on the lists
        const lists = Promise.all(users.map(({ id }) => auth.listSessions(id)));
        await runAll(scheduler, settle);
        const listed = (await lists).map((list) => list.map(({ id }) => id));

        for (const { token, session } of tokens) {
          const client = await createTestClient(app);
          const response = client.get('/auth/me', bearer(token));
          await runAll(scheduler, settle);

          expect((await response).status).toBe(
            listed[session.user].includes(session.id) ? 200 : 401,
          );
        }
      },
    ),
    { numRuns: 200 },
  );
}, 60_000);

interface OtpState {
  attempts: number;
  alive: boolean;
}

interface OtpCall {
  correct: boolean;
  consume: boolean;
  user: 'owner' | 'other' | 'any';
}

const otpCallArb: fc.Arbitrary<OtpCall> = fc.record({
  correct: fc.boolean(),
  consume: fc.boolean(),
  user: fc.constantFrom('owner' as const, 'other' as const, 'any' as const),
});

const userOf = (user: 'owner' | 'other' | 'any') =>
  user === 'any' ? null : users[user === 'owner' ? 0 : 1];

/** Run each call when the scheduler lets it, and record when it ran. */
async function runCalls<Call>(
  scheduler: fc.Scheduler,
  calls: Call[],
  run: (call: Call) => Promise<string>,
) {
  const tick = createClock();
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const results = calls.map((call) =>
    scheduler.schedule(Promise.resolve(), 'start').then(async () => {
      const start = tick();
      const answer = await run(call).catch(unlessInvalid);
      return { call, start, end: tick(), answer };
    }),
  );
  await runAll(scheduler, settle);
  return Promise.all(results);
}

test('OTP verifications at once are the same as one at a time', async () => {
  await fc.assert(
    fc.property(
      fc.scheduler(),
      fc.array(otpCallArb, { minLength: 1, maxLength: 7 }),
      async (scheduler, calls) => {
        const tokenStorage = new ScheduledTokenStorage(scheduler);
        const auth = createAuth<User>({
          getUserById: async (id) => ({ id }),
          filterUser: (user) => user,
          tokenStorage,
          providers: [],
        });
        const created = auth.createOtp(users[0]);
        await runAll(scheduler, () => Promise.resolve());
        const { challengeId, otp } = await created;
        const { maxAttempts } = JSON.parse(
          (await tokenStorage.peek(`otp:${challengeId}`))!,
        );
        tokenStorage.reads = [];

        const results = await runCalls(scheduler, calls, (call) =>
          auth.verifyOtp(
            challengeId,
            call.correct ? otp : otp === '999999' ? '100000' : '999999',
            userOf(call.user),
            call.consume,
          ),
        );

        // The challenge as it is stored now
        const stored = await tokenStorage.peek(`otp:${challengeId}`);
        const attempts: number | null =
          stored === null ? null : JSON.parse(stored).attempts;

        const step = (
          state: OtpState,
          call: OtpCall,
        ): [OtpState, string | null] => {
          if (!state.alive || call.user === 'other') {
            return [state, null];
          }
          if (!call.correct) {
            const next = state.attempts + 1;
            return [{ attempts: next, alive: next < maxAttempts }, null];
          }
          return [{ ...state, alive: !call.consume }, users[0].id];
        };

        expect(
          isLinearizable(results, { attempts: 0, alive: true }, step, (s) =>
            s.alive ? attempts === s.attempts : attempts === null,
          ),
        ).toBe(true);

        // The compare-and-swap loop ends: a swap only fails when another call
        // swapped, and each call swaps at most once.
        const reads = tokenStorage.reads.filter(
          (key) => key === `otp:${challengeId}`,
        );

        expect(reads.length).toBeLessThanOrEqual(calls.length * calls.length);
      },
    ),
    { numRuns: 300 },
  );
}, 60_000);

type Purpose = 'a' | 'b' | undefined;

interface TokenCall {
  purpose: Purpose;
  consume: boolean;
  user: 'owner' | 'other' | 'any';
  /** Put `purpose` in the token in place of its own, with the same signature */
  tamper: boolean;
}

const purposeArb = fc.constantFrom<Purpose>('a', 'b', undefined);

const tokenCallArb: fc.Arbitrary<TokenCall> = fc.record({
  purpose: purposeArb,
  consume: fc.boolean(),
  user: fc.constantFrom('owner' as const, 'other' as const, 'any' as const),
  tamper: fc.boolean(),
});

/** The token with `purpose` in place of its own, and the same signature. */
const tamper = (token: string, purpose: Purpose) => {
  const decoded = JSON.parse(Buffer.from(token, 'base64url').toString());
  const { purpose: _, ...payload } = decoded.payload;
  return Buffer.from(
    JSON.stringify({
      ...decoded,
      payload: purpose === undefined ? payload : { ...payload, purpose },
    }),
  ).toString('base64url');
};

test('temporary token verifications at once are the same as one at a time', async () => {
  await fc.assert(
    fc.property(
      fc.scheduler(),
      purposeArb,
      fc.array(tokenCallArb, { minLength: 1, maxLength: 7 }),
      async (scheduler, purpose, calls) => {
        const tokenStorage = new ScheduledTokenStorage(scheduler);
        const auth = createAuth<User>({
          getUserById: async (id) => ({ id }),
          filterUser: (user) => user,
          tokenStorage,
          providers: [],
        });
        const created = auth.createTemporaryToken(users[0], { purpose });
        await runAll(scheduler, () => Promise.resolve());
        const token = await created;

        // A tampered token that is the same as the token is not tampered
        const isTampered = (call: TokenCall) =>
          call.tamper && call.purpose !== purpose;

        const results = await runCalls(scheduler, calls, (call) =>
          auth.verifyTemporaryToken(
            isTampered(call) ? tamper(token, call.purpose) : token,
            userOf(call.user),
            { consume: call.consume, purpose: call.purpose },
          ),
        );

        const step = (
          alive: boolean,
          call: TokenCall,
        ): [boolean, string | null] => {
          if (
            !alive ||
            isTampered(call) ||
            (purpose !== undefined && call.purpose !== purpose) ||
            call.user === 'other'
          ) {
            return [alive, null];
          }
          return [!call.consume, users[0].id];
        };
        const stored = await tokenStorage.peek(token);

        expect(
          isLinearizable(results, true, step, (alive) =>
            alive ? stored === users[0].id : stored === null,
          ),
        ).toBe(true);
      },
    ),
    { numRuns: 300 },
  );
}, 60_000);
