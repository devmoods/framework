/**
 * Models of `resolveClientIp()`, `resolveProtocol()` and `resolveHost()` in
 * packages/@devmoods/express-extras/src/http/trustProxy.ts, and the subnet
 * checks of `compileTrustProxy()` on 32- and 128-bit addresses.
 */
import {
  type Bool,
  type Int,
  type Str,
  firstBefore,
  prove,
  refute,
  S,
  section,
  uninterpreted,
  Z3,
} from './lib.ts';

/** The parts of a request the functions read. `''` is a missing value. */
export interface PeerRequest {
  /** `req.socket.remoteAddress` */
  remoteAddress: Str;
  /** `req.socket.encrypted` */
  encrypted: Bool;
  /** `X-Forwarded-Proto`. Node joins repeated headers with `, `. */
  forwardedProto: Str;
  /** `X-Forwarded-Host` */
  forwardedHost: Str;
  /** `Host` */
  host: Str;
}

export interface TrustHelpers {
  /** The compiled `trust proxy`: any `TrustProxyFn` in a proof. */
  trust(ip: Str, hop: Int | number): Promise<Bool>;
  /** `String.prototype.trim()` */
  trim(s: Str): Promise<Str>;
  /** `String.prototype.toLowerCase()` */
  lower(s: Str): Promise<Str>;
}

const peerTrusted = async (req: PeerRequest, h: TrustHelpers) =>
  Z3.And(req.remoteAddress.neq(S('')), await h.trust(req.remoteAddress, 0));

export async function resolveProtocol(
  req: PeerRequest,
  h: TrustHelpers,
): Promise<Str> {
  const base = Z3.If(req.encrypted, S('https'), S('http')) as Str;
  const proto = await h.lower(
    await h.trim(firstBefore(req.forwardedProto, ',')),
  );
  return Z3.If(
    Z3.Or(Z3.Not(await peerTrusted(req, h)), req.forwardedProto.eq(S(''))),
    base,
    Z3.If(proto.eq(S('')), base, proto),
  ) as Str;
}

export async function resolveHost(
  req: PeerRequest,
  h: TrustHelpers,
): Promise<Str> {
  const host = await h.trim(firstBefore(req.forwardedHost, ','));
  return Z3.If(
    Z3.And(
      await peerTrusted(req, h),
      req.forwardedHost.neq(S('')),
      host.neq(S('')),
    ),
    host,
    req.host,
  ) as Str;
}

/**
 * `resolveClientIp()`, with the loop unrolled for the entries of
 * `X-Forwarded-For` after `parseForwardedFor()`. `''` when there is no
 * remote address (the code gives `undefined`).
 */
export async function resolveClientIp(
  req: PeerRequest,
  forwarded: Str[],
  h: TrustHelpers,
): Promise<Str> {
  // From the end of the loop back to the start
  let result: Str = forwarded.length > 0 ? forwarded[0] : req.remoteAddress;

  for (let i = 0, hop = forwarded.length; i < forwarded.length; i++, hop--) {
    result = Z3.If(
      Z3.Not(await h.trust(forwarded[i], hop)),
      forwarded[i],
      result,
    ) as Str;
  }
  return Z3.If(
    req.remoteAddress.eq(S('')),
    S(''),
    Z3.If(
      Z3.Not(await h.trust(req.remoteAddress, 0)),
      req.remoteAddress,
      result,
    ),
  ) as Str;
}

// Subnet checks, on numbers. Node's BlockList checks an IPv4 address
// against IPv6 rules, and an IPv4-mapped IPv6 address against IPv4 rules, as
// the address `::ffff:a.b.c.d`.

export const v4 = (name: string) => Z3.BitVec.const(name, 32);
export const v6 = (name: string) => Z3.BitVec.const(name, 128);
type V4 = ReturnType<typeof v4>;
type V6 = ReturnType<typeof v6>;

/** `::ffff:a.b.c.d` */
export const mapped = (x: V4): V6 =>
  Z3.Concat(Z3.BitVec.val(0xffffn, 96), x) as V6;

/** A prefix length, as a number with as many bits as the address. */
export const bv = (value: number, bits: 32 | 128) => Z3.BitVec.val(value, bits);

/** The first `prefix` bits of `ip` and `base` are the same. */
export const inSubnet = <B extends V4 | V6>(
  ip: B,
  base: B,
  prefix: B,
): Bool => {
  const bits = ip.size() as 32 | 128;
  return ip
    .xor(base as never)
    .lshr(bv(bits, bits).sub(prefix as never) as never)
    .eq(bv(0, bits) as never);
};

export async function proofs() {
  section('trustProxy: resolveClientIp() on any X-Forwarded-For');
  await clientIpProofs();
  section('trustProxy: an untrusted peer');
  await untrustedPeerProofs();
  section('trustProxy: the last peer');
  await lastPeerProof();
  section('trustProxy: IPv4-mapped IPv6 addresses');
  await mappedProofs();
}

const symbolicHelpers = (): TrustHelpers => {
  const trust = Z3.Function.declare(
    'trust',
    Z3.String.sort(),
    Z3.Int.sort(),
    Z3.Bool.sort(),
  );
  return {
    trust: async (ip, hop) => trust.call(ip, hop) as Bool,
    trim: uninterpreted('trim'),
    lower: uninterpreted('lower'),
  };
};

const symbolicRequest = (prefix: string): PeerRequest => ({
  remoteAddress: Z3.String.const(`${prefix}remoteAddress`),
  encrypted: Z3.Bool.const(`${prefix}encrypted`),
  forwardedProto: Z3.String.const(`${prefix}forwardedProto`),
  forwardedHost: Z3.String.const(`${prefix}forwardedHost`),
  host: Z3.String.const(`${prefix}host`),
});

/**
 * The loop of `resolveClientIp()`, for any number of entries: they are
 * `entry(0)` to `entry(n - 1)`. Proved with a loop invariant: each step of
 * the loop keeps it, and when the loop ends, what it returns is the
 * rightmost untrusted entry, or the first entry when all are trusted.
 */
async function clientIpProofs() {
  const trust = Z3.Function.declare(
    'trust',
    Z3.String.sort(),
    Z3.Int.sort(),
    Z3.Bool.sort(),
  );
  const entry = Z3.Function.declare('entry', Z3.Int.sort(), Z3.String.sort());
  const n = Z3.Int.const('n');
  const i = Z3.Int.const('i');
  const hop = Z3.Int.const('hop');
  const j = Z3.Int.const('j');
  const trusted = (k: Int) => trust.call(entry.call(k), n.sub(k)) as Bool;

  /** Entries `from + 1` to `n - 1` are trusted at their hop. */
  const trustedAfter = (from: Int) =>
    Z3.ForAll([j], Z3.Implies(Z3.And(j.gt(from), j.lt(n)), trusted(j)));

  /** The spec: `k` is the rightmost entry that is not trusted. */
  const rightmostUntrusted = (k: Int) =>
    Z3.And(k.ge(0), k.lt(n), Z3.Not(trusted(k)), trustedAfter(k));

  // hop is the number of the proxy, counted from the app: 0 is the peer.
  const invariant = (index: Int, hopNo: Int) =>
    Z3.And(
      hopNo.eq(n.sub(index)),
      index.ge(-1),
      index.lt(n),
      trustedAfter(index),
    );

  await prove(
    'the loop starts with the invariant (i = n - 1, hop = 1)',
    Z3.Implies(n.ge(1), invariant(n.sub(1), Z3.Int.val(1))),
  );
  await prove(
    'a trusted entry keeps the invariant (i - 1, hop + 1)',
    Z3.Implies(
      Z3.And(
        invariant(i, hop),
        i.ge(0),
        trust.call(entry.call(i), hop) as Bool,
      ),
      invariant(i.sub(1), hop.add(1)),
    ),
  );
  await prove(
    'the entry it returns in the loop is the rightmost untrusted one',
    Z3.Implies(
      Z3.And(
        invariant(i, hop),
        i.ge(0),
        Z3.Not(trust.call(entry.call(i), hop) as Bool),
      ),
      rightmostUntrusted(i),
    ),
  );
  await prove(
    'after the loop, all entries are trusted, and it returns entry(0)',
    Z3.Implies(
      Z3.And(n.ge(1), invariant(Z3.Int.val(-1), hop)),
      trustedAfter(Z3.Int.val(-1)),
    ),
  );
  const k = Z3.Int.const('k');
  await prove(
    'there is only one rightmost untrusted entry',
    Z3.Implies(Z3.And(rightmostUntrusted(i), rightmostUntrusted(k)), i.eq(k)),
  );

  // The same, on the unrolled model, for up to 6 entries. It ties the
  // invariant to the model the conformance check runs.
  const h = symbolicHelpers();
  const req = symbolicRequest('');

  for (let count = 1; count <= 6; count++) {
    const entries = Array.from({ length: count }, (_, index) =>
      Z3.String.const(`xff${index}`),
    );
    const result = await resolveClientIp(req, entries, h);
    const trustedAt = await Promise.all(
      entries.map((e, index) => h.trust(e, count - index)),
    );
    let expected: Str = entries[0];

    for (let index = 0; index < count; index++) {
      expected = Z3.If(
        Z3.Not(trustedAt[index]),
        entries[index],
        expected,
      ) as Str;
    }
    const spec = entries.map((e, index) =>
      Z3.Implies(
        Z3.And(Z3.Not(trustedAt[index]), ...trustedAt.slice(index + 1)),
        result.eq(e),
      ),
    );
    await prove(
      `the unrolled model gives the rightmost untrusted entry (${count} entries)`,
      Z3.Implies(
        Z3.And(
          req.remoteAddress.neq(S('')),
          await h.trust(req.remoteAddress, 0),
        ),
        Z3.And(
          ...spec,
          Z3.Implies(Z3.And(...trustedAt), result.eq(entries[0])),
        ),
      ),
    );
  }

  // An attacker writes `a0, a1`, the client is `c`, and one proxy adds `c`.
  // When `c` is trusted too, the loop goes on to the entries of the attacker.
  const [a0, a1, c] = ['a0', 'a1', 'c'].map((name) => Z3.String.const(name));
  const result = await resolveClientIp(req, [a0, a1, c], h);
  await refute(
    'it never gives an entry left of the client, also when the client is trusted',
    Z3.Implies(
      Z3.And(
        req.remoteAddress.neq(S('')),
        await h.trust(req.remoteAddress, 0),
        Z3.Distinct(a0, a1, c),
      ),
      result.eq(c),
    ),
    {
      a0,
      a1,
      c,
      'trust(a1, 2)': await h.trust(a1, 2),
      'trust(c, 1)': await h.trust(c, 1),
      resolveClientIp: result,
    },
  );
  await prove(
    'it gives the client when the client is not trusted',
    Z3.Implies(
      Z3.And(
        req.remoteAddress.neq(S('')),
        await h.trust(req.remoteAddress, 0),
        Z3.Not(await h.trust(c, 1)),
      ),
      result.eq(c),
    ),
  );
}

async function untrustedPeerProofs() {
  const h = symbolicHelpers();
  const a = symbolicRequest('a.');
  const b = symbolicRequest('b.');
  const entries = Array.from({ length: 4 }, (_, index) =>
    Z3.String.const(`xff${index}`),
  );
  const untrusted = Z3.Or(
    a.remoteAddress.eq(S('')),
    Z3.Not(await h.trust(a.remoteAddress, 0)),
  );

  await prove(
    'resolveClientIp() gives the remote address, for any X-Forwarded-For',
    Z3.Implies(
      untrusted,
      (await resolveClientIp(a, entries, h)).eq(a.remoteAddress),
    ),
  );
  await prove(
    'resolveProtocol() gives the protocol of the socket',
    Z3.Implies(
      untrusted,
      (await resolveProtocol(a, h)).eq(
        Z3.If(a.encrypted, S('https'), S('http')) as Str,
      ),
    ),
  );
  await prove(
    'resolveHost() gives the Host header',
    Z3.Implies(untrusted, (await resolveHost(a, h)).eq(a.host)),
  );

  // Two requests from the same peer, the same in all but X-Forwarded-*
  const sameButForwarded = Z3.And(
    a.remoteAddress.eq(b.remoteAddress),
    a.encrypted.eq(b.encrypted),
    a.host.eq(b.host),
  );
  await prove(
    'X-Forwarded-Proto and X-Forwarded-Host change nothing',
    Z3.Implies(
      Z3.And(untrusted, sameButForwarded),
      Z3.And(
        (await resolveProtocol(a, h)).eq(await resolveProtocol(b, h)),
        (await resolveHost(a, h)).eq(await resolveHost(b, h)),
      ),
    ),
  );
}

/** One call with a fixed set of rules. An empty cache has no invariant to meet. */
async function lastPeerProof() {
  const valid = Z3.Function.declare('valid', Z3.String.sort(), Z3.Bool.sort());
  const matches = Z3.Function.declare(
    'matches',
    Z3.String.sort(),
    Z3.Bool.sort(),
  );
  const check = (ip: Str) =>
    Z3.And(valid.call(ip) as Bool, matches.call(ip) as Bool);
  const ip = Z3.String.const('ip');
  const peer = Z3.Int.const('hop').eq(0);
  const filled = Z3.Bool.const('filled');
  const lastPeer = Z3.String.const('lastPeer');
  const lastTrusted = Z3.Bool.const('lastTrusted');
  const hit = Z3.And(peer, filled, ip.eq(lastPeer));
  const store = Z3.And(peer, Z3.Not(hit), valid.call(ip) as Bool);
  const result = Z3.If(hit, lastTrusted, check(ip));
  const nextPeer = Z3.If(store, ip, lastPeer) as Str;
  const nextTrusted = Z3.If(store, result, lastTrusted);

  await prove(
    'the answer and any saved answer agree with a fresh check',
    Z3.Implies(
      Z3.Implies(filled, lastTrusted.eq(check(lastPeer))),
      Z3.And(
        result.eq(check(ip)),
        Z3.Implies(Z3.Or(filled, store), nextTrusted.eq(check(nextPeer))),
      ),
    ),
  );
}

async function mappedProofs() {
  const x = v4('x');
  const base = v4('base');
  const prefix = v4('prefix');
  await prove(
    'an IPv4 rule matches a.b.c.d iff its mapped rule (prefix + 96) matches ::ffff:a.b.c.d',
    Z3.Implies(
      prefix.ule(32),
      inSubnet(x, base, prefix).eq(
        inSubnet(mapped(x), mapped(base), prefix.zeroExt(96).add(96) as V6),
      ),
    ),
  );

  // An IPv6 rule matches the mapped addresses of an IPv4 rule, or none: so
  // checking an IPv4 address against IPv6 rules as ::ffff:a.b.c.d is sound.
  const base6 = v6('base6');
  const prefix6 = v6('prefix6');
  const short = prefix6.ule(96);
  await prove(
    'an IPv6 rule matches the mapped addresses of one IPv4 subnet, or none',
    Z3.Implies(
      prefix6.ule(128),
      inSubnet(mapped(x), base6, prefix6).eq(
        Z3.And(
          inSubnet(
            mapped(bv(0, 32) as V4),
            base6,
            Z3.If(short, prefix6, bv(96, 128)) as V6,
          ),
          inSubnet(
            x,
            Z3.Extract(31, 0, base6) as V4,
            Z3.If(short, bv(0, 32), Z3.Extract(31, 0, prefix6.sub(96))) as V4,
          ),
        ),
      ),
    ),
  );
  const y = v4('y');
  await prove(
    'two IPv4 addresses map to two IPv6 addresses',
    Z3.Implies(x.neq(y), mapped(x).neq(mapped(y))),
  );
}
