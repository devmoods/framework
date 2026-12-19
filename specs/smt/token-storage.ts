/**
 * A model of `COMPARE_AND_SWAP_SCRIPT` in
 * packages/@devmoods/express-extras/src/auth/tokenStorage.ts, as
 * `RedisTokenStorage.compareAndSwap()` calls it.
 */
import {
  type Bool,
  type Int,
  type Str,
  prove,
  refute,
  section,
  Z3,
} from './lib.ts';

/** The token key in Redis. */
export interface TokenKey {
  exists: Bool;
  value: Str;
  hasTtl: Bool;
  ttl: Int;
}

const If = <T extends Bool | Int | Str>(c: Bool, a: T, b: T) =>
  Z3.If(c, a, b) as T;

/**
 * `compareAndSwap(token, expected, value)`: `hasValue` is `value !== null`.
 * Then the script gets `[expected, value]`, else `[expected]`.
 */
export function compareAndSwap(
  key: TokenKey,
  expected: Str,
  hasValue: Bool,
  value: Str,
) {
  // GET gives nil for a missing key, and nil ~= ARGV[1]
  const matches = Z3.And(key.exists, key.value.eq(expected));
  return {
    result: If(matches, Z3.Int.val(1), Z3.Int.val(0)),
    after: {
      // DEL, or SET ... KEEPTTL
      exists: If(matches, hasValue, key.exists),
      value: If(Z3.And(matches, hasValue), value, key.value),
      hasTtl: key.hasTtl,
      ttl: key.ttl,
    } satisfies TokenKey,
  };
}

const same = (a: TokenKey, b: TokenKey) =>
  Z3.And(
    a.exists.eq(b.exists),
    Z3.Implies(
      a.exists,
      Z3.And(a.value.eq(b.value), a.hasTtl.eq(b.hasTtl), a.ttl.eq(b.ttl)),
    ),
  );

export async function proofs() {
  section('tokenStorage: COMPARE_AND_SWAP_SCRIPT');
  const key: TokenKey = {
    exists: Z3.Bool.const('exists'),
    value: Z3.String.const('value'),
    hasTtl: Z3.Bool.const('hasTtl'),
    ttl: Z3.Int.const('ttl'),
  };
  const expected = Z3.String.const('expected');
  const hasValue = Z3.Bool.const('hasValue');
  const value = Z3.String.const('value.new');
  const { result, after } = compareAndSwap(key, expected, hasValue, value);
  const matches = Z3.And(key.exists, key.value.eq(expected));

  await prove(
    'it returns 1 iff GET KEYS[1] == ARGV[1]',
    result.eq(1).eq(matches),
  );
  await prove(
    'it changes the key only when GET KEYS[1] == ARGV[1]',
    Z3.Implies(Z3.Not(same(key, after)), matches),
  );
  await prove(
    'a missing key is never changed, whatever is expected',
    Z3.Implies(Z3.Not(key.exists), Z3.And(result.eq(0), same(key, after))),
  );
  await prove(
    'with a value it sets it and keeps the TTL',
    Z3.Implies(
      Z3.And(matches, hasValue),
      Z3.And(
        after.exists,
        after.value.eq(value),
        after.hasTtl.eq(key.hasTtl),
        after.ttl.eq(key.ttl),
      ),
    ),
  );
  await prove(
    'without a value it deletes the key',
    Z3.Implies(Z3.And(matches, Z3.Not(hasValue)), Z3.Not(after.exists)),
  );
  await refute(
    'it returns 1 only when the key changes',
    Z3.Implies(result.eq(1), Z3.Not(same(key, after))),
    { value: key.value, expected, 'value, new': value, hasValue, result },
  );
}
