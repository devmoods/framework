/**
 * A model of `consumeScript` in
 * packages/@devmoods/express-extras/src/rate-limit.ts, and of the
 * `Retry-After` header the middleware sets from it.
 */
import {
  type Bool,
  type Int,
  type Real,
  prove,
  refute,
  section,
  Z3,
} from './lib.ts';

/** The counter key in Redis. */
export interface Counter {
  exists: Bool;
  count: Int;
  /** It has an expiry. Without one, PTTL gives -1. */
  hasTtl: Bool;
  /** PTTL in ms. Redis gives 0 in the last ms before the key expires. */
  ttl: Int;
}

export interface Consumed {
  allowed: Bool;
  /** What the script returns as `count` and `ttlMs` */
  count: Int;
  ttlMs: Int;
  after: Counter;
}

const If = <T extends Bool | Int>(c: Bool, a: T, b: T) => Z3.If(c, a, b) as T;

/** One run of the script: `max` is ARGV[1], `window` (ms) is ARGV[2]. */
export function consume(key: Counter, max: Int, window: Int): Consumed {
  const count = If(key.exists, key.count, Z3.Int.val(0));
  const pttl = If(
    key.exists,
    If(key.hasTtl, key.ttl, Z3.Int.val(-1)),
    Z3.Int.val(-2),
  );
  const created = pttl.eq(-2);
  // Repair counters that have lost their expiry
  const ttl = If(pttl.eq(-1), window, pttl);
  const refused = Z3.And(Z3.Not(created), count.ge(max));
  const newCount = If(created, Z3.Int.val(1), If(refused, count, count.add(1)));
  return {
    allowed: Z3.Not(refused),
    count: newCount,
    ttlMs: If(created, window, ttl),
    after: {
      exists: Z3.Bool.val(true),
      count: newCount,
      hasTtl: Z3.Bool.val(true),
      ttl: If(created, window, ttl),
    },
  };
}

/** `Math.max(1, Math.ceil(ttlMs / 1000))` */
export function retryAfter(ttlMs: Int): Int {
  const seconds = Z3.ToReal(ttlMs).div(1000) as Real;
  const ceil = Z3.ToInt(seconds.neg()).neg() as Int;
  return If(ceil.ge(1), ceil, Z3.Int.val(1));
}

const counter = (prefix: string): Counter => ({
  exists: Z3.Bool.const(`${prefix}exists`),
  count: Z3.Int.const(`${prefix}count`),
  hasTtl: Z3.Bool.const(`${prefix}hasTtl`),
  ttl: Z3.Int.const(`${prefix}ttl`),
});

export async function proofs() {
  section('rate-limit: consumeScript');
  const key = counter('');
  const max = Z3.Int.const('max');
  const windowSeconds = Z3.Int.const('windowSeconds');
  const window = windowSeconds.mul(1000);
  /** What rateLimit() lets through, and what Redis can have. */
  const valid = Z3.And(
    max.ge(1),
    windowSeconds.ge(1),
    Z3.Implies(Z3.And(key.exists, key.hasTtl), key.ttl.ge(0)),
  );
  const run = consume(key, max, window);
  const refused = Z3.Not(run.allowed);

  // The count of the requests let through in the window of the key. A
  // window ends when the key expires.
  const accepted = Z3.Int.const('accepted');
  const invariant = (k: Counter, acc: Int) =>
    Z3.And(
      Z3.Implies(
        k.exists,
        Z3.And(
          k.count.ge(0),
          k.count.le(max),
          acc.eq(k.count),
          Z3.Implies(k.hasTtl, Z3.And(k.ttl.ge(0), k.ttl.le(window))),
        ),
      ),
      Z3.Implies(Z3.Not(k.exists), acc.eq(0)),
    );
  const base = Z3.And(max.ge(1), windowSeconds.ge(1));

  await prove(
    'invariant: at most max let through in a window (no key, 0 let through)',
    Z3.Implies(
      Z3.And(base, Z3.Not(key.exists), accepted.eq(0)),
      invariant(key, accepted),
    ),
  );
  await prove(
    'invariant: a run of the script keeps it',
    Z3.Implies(
      Z3.And(base, invariant(key, accepted)),
      invariant(
        run.after,
        If(
          key.exists,
          If(run.allowed, accepted.add(1), accepted),
          Z3.Int.val(1),
        ),
      ),
    ),
  );
  const ms = Z3.Int.const('ms');
  const left = key.ttl.sub(ms);
  // Redis expires a key when now > the time it expires at
  const expires = Z3.And(key.exists, key.hasTtl, left.lt(0));
  await prove(
    'invariant: time keeps it (the key expires, or its TTL goes down)',
    Z3.Implies(
      Z3.And(base, invariant(key, accepted), ms.ge(0)),
      invariant(
        {
          exists: Z3.And(key.exists, Z3.Not(expires)),
          count: key.count,
          hasTtl: key.hasTtl,
          ttl: If(key.hasTtl, left, key.ttl),
        },
        If(expires, Z3.Int.val(0), accepted),
      ),
    ),
  );
  await prove(
    'invariant: a key that loses its expiry (PERSIST) keeps it',
    Z3.Implies(
      Z3.And(base, invariant(key, accepted)),
      invariant({ ...key, hasTtl: Z3.Bool.val(false) }, accepted),
    ),
  );
  await prove(
    'a request let through gets a count of at most max',
    Z3.Implies(
      Z3.And(base, invariant(key, accepted), run.allowed),
      run.count.le(max),
    ),
  );

  await prove(
    'a refused request changes neither the count nor an expiry the key has',
    Z3.Implies(
      Z3.And(valid, refused),
      Z3.And(
        run.after.exists.eq(key.exists),
        run.after.count.eq(key.count),
        Z3.Implies(key.hasTtl, run.after.ttl.eq(key.ttl)),
      ),
    ),
  );
  await refute(
    'a refused request never changes the TTL',
    Z3.Implies(
      Z3.And(valid, refused),
      Z3.And(
        run.after.hasTtl.eq(key.hasTtl),
        Z3.Implies(key.hasTtl, run.after.ttl.eq(key.ttl)),
      ),
    ),
    {
      'key.exists': key.exists,
      'key.hasTtl': key.hasTtl,
      'key.count': key.count,
      max,
      allowed: run.allowed,
      'after.hasTtl': run.after.hasTtl,
      'after.ttl': run.after.ttl,
    },
  );
  await prove(
    'a key without expiry gets the window as TTL, and keeps its count',
    Z3.Implies(
      Z3.And(valid, key.exists, Z3.Not(key.hasTtl)),
      Z3.And(
        run.after.hasTtl,
        run.after.ttl.eq(window),
        run.after.count.eq(If(run.allowed, key.count.add(1), key.count)),
      ),
    ),
  );

  const header = retryAfter(run.ttlMs);
  await prove(
    'a refused request gets Retry-After >= 1',
    Z3.Implies(Z3.And(valid, refused), header.ge(1)),
  );
  await prove(
    'and Retry-After <= the window in seconds',
    Z3.Implies(
      Z3.And(valid, invariant(key, accepted), refused),
      header.le(windowSeconds),
    ),
  );
  await refute(
    'a refused request gets ttlMs > 0 (so Math.max(1, ...) is needed)',
    Z3.Implies(Z3.And(valid, refused), run.ttlMs.gt(0)),
    { 'key.ttl': key.ttl, ttlMs: run.ttlMs, 'Retry-After': header },
  );
}
