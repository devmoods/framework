/**
 * The models against the code: the real functions from the built
 * express-extras, and the Lua scripts on a real Redis, get the same inputs
 * as the models, and must give the same results. The helpers of the models
 * are the real functions here (`URL.parse()`, the HMAC, `trim()`).
 *
 * Needs `pnpm run build` and Redis at REDIS_URL (redis://localhost:6379).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { type IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';

import * as fc from 'fast-check';

import { type CsrfHelpers, checkRequest } from './csrf.ts';
import {
  boolValue,
  concrete,
  intValue,
  mismatch,
  ok,
  S,
  section,
  strValue,
  Z3,
} from './lib.ts';
import { consume, retryAfter } from './rate-limit.ts';
import { compareAndSwap } from './token-storage.ts';
import {
  inSubnet,
  mapped,
  type PeerRequest,
  resolveClientIp as modelClientIp,
  resolveHost as modelHost,
  resolveProtocol as modelProtocol,
  type TrustHelpers,
} from './trust-proxy.ts';

import {
  loadConfig,
  config as settings,
} from '../../packages/@devmoods/config/dist/index.js';
import { RedisTokenStorage } from '../../packages/@devmoods/express-extras/dist/auth/tokenStorage.js';
import { config } from '../../packages/@devmoods/express-extras/dist/config.js';
import { csrf } from '../../packages/@devmoods/express-extras/dist/csrf.js';
import {
  compileTrustProxy,
  DEFAULT_TRUST_PROXY,
  resolveClientIp,
  resolveHost,
  resolveProtocol,
} from '../../packages/@devmoods/express-extras/dist/http/trustProxy.js';
import { type TrustProxyOption } from '../../packages/@devmoods/express-extras/dist/http/types.js';
import { rateLimit } from '../../packages/@devmoods/express-extras/dist/rate-limit.js';
import {
  connectRedis,
  createRedis,
} from '../../packages/@devmoods/express-extras/dist/redis.js';

const PUBLIC_URL = 'https://app.example.com';
const CSRF_SECRET = 'smt-conformance';
process.env.PUBLIC_URL = PUBLIC_URL;
process.env.CSRF_SECRET = CSRF_SECRET;
process.env.LOG_LEVEL = 'FATAL';
process.env.REDIS_URL ??= 'redis://localhost:6379';
loadConfig(config);

const RUNS = Number(process.env.RUNS ?? 100);

/** Run `property` on random inputs; the model and the code must agree. */
async function check<T>(
  name: string,
  input: fc.Arbitrary<T>,
  run: (value: T) => Promise<{ model: unknown; code: unknown }>,
  numRuns = RUNS,
) {
  const start = Date.now();
  try {
    await fc.assert(
      fc.property(input, async (value) => {
        const { model, code } = await run(value);
        if (!isDeepStrictEqual(model, code)) {
          throw new Error(JSON.stringify({ model, code }));
        }
      }),
      { numRuns },
    );
    ok(`${name} (${numRuns} runs)`, start);
  } catch (error) {
    const { message, cause } = error as Error;
    mismatch(
      name,
      `${message}\n${(cause as Error | undefined)?.message ?? ''}`,
    );
  }
}

// trustProxy

const addresses = [
  '203.0.113.5',
  '198.51.100.1',
  '10.0.0.2',
  '127.0.0.1',
  '192.168.1.1',
  '172.16.0.9',
  '::1',
  '::ffff:10.1.2.3',
  '::ffff:7f00:1',
  '::FFFF:203.0.113.9',
  'fe80::1',
  'fc00::7',
  '2001:db8::1',
  'unknown',
];
const trustOptions: TrustProxyOption[] = [
  DEFAULT_TRUST_PROXY,
  `${DEFAULT_TRUST_PROXY}, linklocal`,
  'loopback',
  '203.0.113.0/24, 10.0.0.0/8',
  '::ffff:10.0.0.0/104, ::1',
  '2001:db8::/32',
  true,
  false,
  0,
  1,
  2,
  3,
];

const trustHelpers = (trust: (ip: string, hop: number) => boolean) =>
  ({
    trust: async (ip, hop) =>
      Z3.Bool.val(
        trust(
          await strValue(ip),
          typeof hop === 'number' ? hop : await intValue(hop),
        ),
      ),
    trim: concrete((s) => s.trim()),
    lower: concrete((s) => s.toLowerCase()),
  }) satisfies TrustHelpers;

const peer = fc.record({
  remoteAddress: fc.constantFrom('', ...addresses),
  encrypted: fc.boolean(),
  forwardedFor: fc.array(fc.constantFrom(...addresses), { maxLength: 5 }),
  separator: fc.constantFrom(',', ', ', ' , ', ', ,'),
  forwardedProto: fc.constantFrom(
    '',
    'https',
    'HTTP',
    ' https , http',
    ',https',
    'wss,https',
  ),
  forwardedHost: fc.constantFrom(
    '',
    'proxy.example',
    ' a.example , b.example',
    ',x.example',
    'app.example.com:8443',
  ),
  host: fc.constantFrom(
    '',
    'app.example.com',
    'localhost:3000',
    'evil.example',
  ),
});
type Peer = typeof peer extends fc.Arbitrary<infer T> ? T : never;

const peerTerms = (p: Peer): PeerRequest => ({
  remoteAddress: S(p.remoteAddress),
  encrypted: Z3.Bool.val(p.encrypted),
  forwardedProto: S(p.forwardedProto),
  forwardedHost: S(p.forwardedHost),
  host: S(p.host),
});

/** What node:http gives the code. A missing header is not there. */
const incoming = (p: Peer) => {
  const headers: Record<string, string> = {};
  if (p.forwardedFor.length > 0) {
    headers['x-forwarded-for'] = p.forwardedFor.join(p.separator);
  }
  if (p.forwardedProto) {
    headers['x-forwarded-proto'] = p.forwardedProto;
  }
  if (p.forwardedHost) {
    headers['x-forwarded-host'] = p.forwardedHost;
  }
  if (p.host) {
    headers.host = p.host;
  }
  return {
    socket: p.remoteAddress
      ? { remoteAddress: p.remoteAddress, encrypted: p.encrypted }
      : { encrypted: p.encrypted },
    headers,
  } as unknown as IncomingMessage;
};

async function trustProxyConformance() {
  section('trustProxy: the model against the code');
  await check(
    'resolveClientIp(), resolveProtocol() and resolveHost()',
    fc.record({
      option: fc.constantFrom(...trustOptions),
      previous: fc.constantFrom(...addresses),
      peer,
    }),
    async ({ option, previous, peer: p }) => {
      // Compare a rule set used across requests with fresh checks in the model.
      const trust = compileTrustProxy(option);
      trust(previous, 0);
      const h = trustHelpers((ip, hop) => compileTrustProxy(option)(ip, hop));
      const req = peerTerms(p);
      const entries = p.forwardedFor.map((ip) => S(ip));
      const real = incoming(p);
      return {
        model: [
          await strValue(await modelClientIp(req, entries, h)),
          await strValue(await modelProtocol(req, h)),
          await strValue(await modelHost(req, h)),
        ],
        code: [
          resolveClientIp(real, trust) ?? '',
          resolveProtocol(real, trust),
          resolveHost(real, trust),
        ],
      };
    },
  );

  // Subnet rules on numbers, against compileTrustProxy() with the rule and
  // the address written in each way
  const u32 = fc.nat({ max: 0xffff_ffff });
  const dotted = (n: number) =>
    [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff).join('.');

  const hexWords = (n: number) =>
    `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;

  const forms = (n: number) => [
    dotted(n),
    `::ffff:${dotted(n)}`,
    `::FFFF:${dotted(n)}`,
    `::ffff:${hexWords(n)}`,
    `0:0:0:0:0:ffff:${hexWords(n)}`,
  ];

  const v4Value = (n: number) => Z3.BitVec.val(n, 32);

  const near = (base: number) =>
    fc.oneof(
      u32,
      fc.nat({ max: 0xffff }).map((low) => (base ^ low) >>> 0),
    );
  await check(
    'IPv4 rules match the same addresses in all forms',
    u32.chain((base) =>
      fc.record({
        base: fc.constant(base),
        x: near(base),
        prefix: fc.nat({ max: 32 }),
        mappedRule: fc.boolean(),
      }),
    ),
    async ({ base, x, prefix, mappedRule }) => {
      const rule = mappedRule
        ? `::ffff:${dotted(base)}/${prefix + 96}`
        : `${dotted(base)}/${prefix}`;
      const trust = compileTrustProxy(rule);
      const expected = await boolValue(
        inSubnet(v4Value(x), v4Value(base), v4Value(prefix)),
      );
      return {
        model: forms(x).map(() => expected),
        code: forms(x).map((address) => trust(address, 0)),
      };
    },
  );
  await check(
    'IPv6 rules match IPv4 addresses as ::ffff:a.b.c.d',
    fc.record({
      x: u32,
      prefix: fc.nat({ max: 128 }),
      // Most rules with a long prefix in the mapped range, so some match
      inMapped: fc.boolean(),
      high: fc.bigInt({ min: 0n, max: (1n << 96n) - 1n }),
      low: u32,
    }),
    async ({ x, prefix, inMapped, high, low }) => {
      const base = ((inMapped ? 0xffffn : high) << 32n) | BigInt(low);
      const words = Array.from({ length: 8 }, (_, i) =>
        ((base >> BigInt(112 - 16 * i)) & 0xffffn).toString(16),
      );
      const trust = compileTrustProxy(`${words.join(':')}/${prefix}`);
      const expected = await boolValue(
        inSubnet(
          mapped(v4Value(x)),
          Z3.BitVec.val(base, 128),
          Z3.BitVec.val(prefix, 128),
        ),
      );
      return {
        model: forms(x).map(() => expected),
        code: forms(x).map((address) => trust(address, 0)),
      };
    },
  );
}

// csrf

async function csrfConformance() {
  section('csrf: the model against the code');
  const sessions = ['', 'session-1', 'session-12', '1:x|y', 'é'];
  const hmac = (sessionIdentifier: string, token: string) =>
    createHmac('sha256', CSRF_SECRET)
      .update(`${sessionIdentifier.length}:${sessionIdentifier}|${token}`)
      .digest('hex');
  const tokens = ['abc', 'abd', 'x|y', ''];
  // Cookies: good ones, ones for another session or token, and broken ones
  const cookie = fc.oneof(
    fc
      .record({
        token: fc.constantFrom(...tokens),
        session: fc.constantFrom(...sessions),
      })
      .map(({ token, session }) => `${token}|${hmac(session, token)}`),
    fc.constantFrom('', '|', 'abc|', '|abc', 'abc|def|ghi', 'abc'),
  );
  const origins = [
    '',
    PUBLIC_URL,
    'https://evil.example',
    'https://partner.example',
    'http://app.example.com',
    'https://app.example.com:8443',
    'http://localhost:3000',
    'https://proxy.example',
    'null',
  ];

  await check(
    'checkRequest()',
    fc.record({
      method: fc.constantFrom(
        'GET',
        'HEAD',
        'OPTIONS',
        'POST',
        'PUT',
        'DELETE',
        'get',
      ),
      exempt: fc.boolean(),
      fetchMetadata: fc.boolean(),
      cookie: fc.option(cookie, { nil: undefined }),
      token: fc.option(fc.constantFrom(...tokens), { nil: undefined }),
      sessionIdentifier: fc.constantFrom(...sessions),
      secFetchSite: fc.constantFrom(
        '',
        'same-origin',
        'none',
        'same-site',
        'cross-site',
        'Same-Origin',
      ),
      origin: fc.constantFrom(...origins),
      trustedOrigins: fc.subarray(['https://partner.example', PUBLIC_URL]),
      option: fc.constantFrom(...trustOptions),
      peer,
    }),
    async (c) => {
      const trust = compileTrustProxy(c.option);
      const helpers: CsrfHelpers = {
        ...trustHelpers(trust),
        hmac: async (secret, input) =>
          S(
            createHmac('sha256', await strValue(secret))
              .update(await strValue(input))
              .digest('hex'),
          ),
        originOf: concrete((url) => URL.parse(url)?.origin ?? ''),
        trusted: async (origin) =>
          Z3.Bool.val(c.trustedOrigins.includes(await strValue(origin))),
      };
      const model = await strValue(
        await checkRequest(
          {
            method: S(c.method),
            exempt: Z3.Bool.val(c.exempt),
            fetchMetadata: Z3.Bool.val(c.fetchMetadata),
            hasCookie: Z3.Bool.val(c.cookie !== undefined),
            cookie: S(c.cookie ?? ''),
            hasToken: Z3.Bool.val(c.token !== undefined),
            token: S(c.token ?? ''),
            sessionIdentifier: S(c.sessionIdentifier),
            secret: S(CSRF_SECRET),
            secFetchSite: S(c.secFetchSite),
            origin: S(c.origin),
            publicUrl: S(PUBLIC_URL),
            peer: peerTerms(c.peer),
          },
          helpers,
        ),
      );

      const real = incoming(c.peer);
      const headers: Record<string, string> = {};
      if (c.token !== undefined) {
        headers['x-csrf-token'] = c.token;
      }
      if (c.secFetchSite) {
        headers['sec-fetch-site'] = c.secFetchSite;
      }
      if (c.origin) {
        headers.origin = c.origin;
      }
      const req = {
        method: c.method,
        path: '/',
        headers,
        cookies: c.cookie === undefined ? {} : { c: c.cookie },
        protocol: resolveProtocol(real, trust),
        host: resolveHost(real, trust),
      };
      const middleware = csrf({
        strategy: c.fetchMetadata ? 'fetch-metadata' : 'double-submit',
        trustedOrigins: c.trustedOrigins,
        exempt: () => c.exempt,
        cookieName: 'c',
        sessionIdentifier: () => c.sessionIdentifier,
      });
      let code = '';
      try {
        middleware(req as never, {} as never, () => {});
      } catch (error) {
        code = (error as Error).message;
      }
      return { model, code };
    },
  );
}

// Redis

async function redisConformance() {
  const redis = createRedis();
  // Fails after 5 s when Redis is not there, instead of retrying for good
  await connectRedis(redis);
  try {
    await rateLimitConformance(redis);
    await tokenStorageConformance(redis);
  } finally {
    await redis.close();
  }
}

type Redis = ReturnType<typeof createRedis>;

/** PTTL goes down while the test runs. */
const SLACK_MS = 1000;

async function rateLimitConformance(redis: Redis) {
  section('rate-limit: the model against consumeScript in Redis');
  const max = 3;
  const windowSeconds = 60;
  const namespace = `smt:${randomUUID()}`;
  const limiter = rateLimit(redis, {
    namespace,
    max,
    windowSizeInSeconds: windowSeconds,
    getKey: () => 'key',
  });
  const key = `${settings.REDIS_KEY_PREFIX}rate-limit:v2:${encodeURIComponent(namespace)}:key`;

  await check(
    'consumeScript and the headers',
    fc.record({
      exists: fc.boolean(),
      count: fc.nat({ max: max + 2 }),
      hasTtl: fc.boolean(),
      // Each TTL is at least 900 ms above a whole second, so Retry-After
      // is the same when the script runs some ms after the SET
      ttl: fc.constantFrom(1900, 30_000, 59_000),
    }),
    async (state) => {
      await redis.del(key);
      if (state.exists) {
        await redis.set(
          key,
          String(state.count),
          state.hasTtl
            ? { expiration: { type: 'PX', value: state.ttl } }
            : undefined,
        );
      }
      const headers: Record<string, string> = {};
      let error: { status?: number } | undefined;
      await limiter(
        { ip: 'x' } as never,
        {
          setHeader: (name: string, value: string) => {
            headers[name] = value;
          },
        } as never,
        (e?: unknown) => {
          error = e as typeof error;
        },
      );
      const pttl = await redis.pTTL(key);
      const stored = await redis.get(key);

      const run = consume(
        {
          exists: Z3.Bool.val(state.exists),
          count: Z3.Int.val(state.count),
          hasTtl: Z3.Bool.val(state.hasTtl),
          ttl: Z3.Int.val(state.ttl),
        },
        Z3.Int.val(max),
        Z3.Int.val(windowSeconds * 1000),
      );
      const allowed = await boolValue(run.allowed);
      const count = await intValue(run.count);
      const ttlAfter = await intValue(run.after.ttl);
      return {
        model: {
          allowed,
          remaining: String(Math.max(0, max - count)),
          retryAfter: allowed
            ? undefined
            : String(await intValue(retryAfter(run.ttlMs))),
          stored: String(await intValue(run.after.count)),
          ttl: 'within slack',
        },
        code: {
          allowed: error === undefined,
          remaining: headers['X-RateLimit-Remaining'],
          retryAfter:
            error?.status === 429 ? headers['Retry-After'] : undefined,
          stored,
          ttl:
            pttl <= ttlAfter && pttl > ttlAfter - SLACK_MS
              ? 'within slack'
              : `PTTL ${pttl}, model ${ttlAfter}`,
        },
      };
    },
    60,
  );
  // Also the keys without an expiry
  await limiter.clearAll();
}

async function tokenStorageConformance(redis: Redis) {
  section('tokenStorage: the model against COMPARE_AND_SWAP_SCRIPT in Redis');
  const prefix = `${settings.REDIS_KEY_PREFIX}smt:${randomUUID()}:`;
  const storage = new RedisTokenStorage(redis, prefix);
  const key = `${prefix}token`;
  const values = ['a', 'b', ''];

  await check(
    'compareAndSwap()',
    fc.record({
      exists: fc.boolean(),
      value: fc.constantFrom(...values),
      hasTtl: fc.boolean(),
      expected: fc.constantFrom(...values),
      newValue: fc.option(fc.constantFrom('a', 'c', ''), { nil: null }),
    }),
    async (state) => {
      const ttl = 60_000;
      await redis.del(key);
      if (state.exists) {
        await redis.set(
          key,
          state.value,
          state.hasTtl ? { expiration: { type: 'PX', value: ttl } } : undefined,
        );
      }
      const swapped = await storage.compareAndSwap(
        'token',
        state.expected,
        state.newValue,
      );
      const stored = await redis.get(key);
      const pttl = await redis.pTTL(key);

      const run = compareAndSwap(
        {
          exists: Z3.Bool.val(state.exists),
          value: S(state.value),
          hasTtl: Z3.Bool.val(state.hasTtl),
          ttl: Z3.Int.val(ttl),
        },
        S(state.expected),
        Z3.Bool.val(state.newValue !== null),
        S(state.newValue ?? ''),
      );
      const exists = await boolValue(run.after.exists);
      const hasTtl = await boolValue(run.after.hasTtl);
      return {
        model: {
          swapped: (await intValue(run.result)) === 1,
          stored: exists ? await strValue(run.after.value) : null,
          ttl: !exists ? 'none' : hasTtl ? 'kept' : 'no expiry',
        },
        code: {
          swapped,
          stored,
          ttl:
            pttl === -2
              ? 'none'
              : pttl === -1
                ? 'no expiry'
                : pttl > ttl - SLACK_MS
                  ? 'kept'
                  : `PTTL ${pttl}`,
        },
      };
    },
    60,
  );
  await redis.del(key);
}

export async function conformance() {
  await trustProxyConformance();
  await csrfConformance();
  await redisConformance();
}
