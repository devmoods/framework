/**
 * A model of `checkRequest()` in packages/@devmoods/express-extras/src/csrf.ts,
 * both strategies, with `req.protocol` and `req.host` from the models of
 * trustProxy.ts.
 */
import {
  type Bool,
  type Str,
  concrete,
  prove,
  refute,
  S,
  section,
  uninterpreted,
  Z3,
} from './lib.ts';
import {
  type PeerRequest,
  type TrustHelpers,
  resolveHost,
  resolveProtocol,
} from './trust-proxy.ts';

export interface CsrfRequest {
  method: Str;
  /** `exempt(req) === true` */
  exempt: Bool;
  /** `strategy === 'fetch-metadata'`, else `double-submit` */
  fetchMetadata: Bool;
  /** `typeof req.cookies[cookieName] === 'string'` */
  hasCookie: Bool;
  cookie: Str;
  /** `typeof req.headers['x-csrf-token'] === 'string'` */
  hasToken: Bool;
  token: Str;
  sessionIdentifier: Str;
  /** `config.CSRF_SECRET`, `''` when not set */
  secret: Str;
  /** `Sec-Fetch-Site`, `''` when not sent */
  secFetchSite: Str;
  /** `Origin`, `''` when not sent */
  origin: Str;
  /** `config.PUBLIC_URL`, `''` when not set */
  publicUrl: Str;
  peer: PeerRequest;
}

export interface CsrfHelpers extends TrustHelpers {
  /** `createHmac('sha256', secret).update(input).digest('hex')` */
  hmac(secret: Str, input: Str): Promise<Str>;
  /** `URL.parse(url)?.origin`, `''` when it does not parse */
  originOf(url: Str): Promise<Str>;
  /** `trustedOrigins.includes(origin)` */
  trusted(origin: Str): Promise<Bool>;
}

/** The input of the HMAC: `${sessionIdentifier.length}:${sessionIdentifier}|${csrfToken}` */
export const hmacInput = (sessionIdentifier: Str, csrfToken: Str): Str =>
  Z3.String.fromInt(sessionIdentifier.length())
    .concat(':')
    .concat(sessionIdentifier)
    .concat('|')
    .concat(csrfToken);

/** `parseCsrfCookie()`: `cookie.split('|')` must give two parts, not empty. */
export const parseCookie = (cookie: Str) => {
  const bar = cookie.indexOf('|');
  return {
    ok: Z3.And(
      bar.ge(1),
      bar.lt(cookie.length().sub(1)),
      cookie.indexOf('|', bar.add(1)).eq(-1),
    ),
    csrfToken: cookie.extract(0, bar),
    csrfTokenHash: cookie.extract(bar.add(1), cookie.length().sub(bar).sub(1)),
  };
};

/** `getOwnOrigins(req)` has `origin` */
async function isOwnOrigin(req: CsrfRequest, origin: Str, h: CsrfHelpers) {
  const host = await resolveHost(req.peer, h);
  const fromPublicUrl = await h.originOf(req.publicUrl);
  const fromRequest = await h.originOf(
    (await resolveProtocol(req.peer, h)).concat('://').concat(host),
  );
  const usable = (o: Str) => Z3.And(o.neq(S('')), o.neq(S('null')));
  return Z3.Or(
    Z3.And(
      req.publicUrl.neq(S('')),
      usable(fromPublicUrl),
      origin.eq(fromPublicUrl),
    ),
    Z3.And(host.neq(S('')), usable(fromRequest), origin.eq(fromRequest)),
  );
}

const CROSS_ORIGIN = 'Cross-origin request';

async function checkFetchMetadata(req: CsrfRequest, h: CsrfHelpers) {
  const { secFetchSite, origin } = req;
  return Z3.If(
    Z3.Or(secFetchSite.eq(S('same-origin')), secFetchSite.eq(S('none'))),
    S(''),
    Z3.If(
      Z3.And(origin.neq(S('')), await h.trusted(origin)),
      S(''),
      Z3.If(
        secFetchSite.neq(S('')),
        S(CROSS_ORIGIN),
        Z3.If(
          origin.eq(S('')),
          S(''),
          Z3.If(await isOwnOrigin(req, origin, h), S(''), S(CROSS_ORIGIN)),
        ),
      ),
    ),
  ) as Str;
}

async function checkDoubleSubmit(req: CsrfRequest, h: CsrfHelpers) {
  const parsed = parseCookie(req.cookie);
  const expectedHash = await h.hmac(
    req.secret,
    hmacInput(req.sessionIdentifier, req.token),
  );
  const steps: Array<[Bool, string]> = [
    [Z3.Not(req.hasCookie), 'Missing CSRF cookie'],
    [req.secret.eq(S('')), 'CSRF_SECRET is not set'],
    [Z3.Not(parsed.ok), 'Invalid CSRF token format'],
    [Z3.Or(Z3.Not(req.hasToken), req.token.eq(S(''))), 'Missing CSRF token'],
    [parsed.csrfToken.neq(req.token), 'CSRF token mismatch'],
    [parsed.csrfTokenHash.neq(expectedHash), 'Invalid CSRF token'],
  ];
  let result: Str = S('');

  for (const [fails, error] of steps.reverse()) {
    result = Z3.If(fails, S(error), result) as Str;
  }
  return result;
}

/**
 * `checkRequest()`: `''` when it lets the request through, else the
 * message of the error it throws.
 */
export async function checkRequest(
  req: CsrfRequest,
  h: CsrfHelpers,
): Promise<Str> {
  const safe = Z3.Or(
    req.method.eq(S('GET')),
    req.method.eq(S('HEAD')),
    req.method.eq(S('OPTIONS')),
  );
  return Z3.If(
    Z3.Or(req.exempt, safe),
    S(''),
    Z3.If(
      req.fetchMetadata,
      await checkFetchMetadata(req, h),
      await checkDoubleSubmit(req, h),
    ),
  ) as Str;
}

const symbolicRequest = (prefix = ''): CsrfRequest => {
  const str = (name: string) => Z3.String.const(`${prefix}${name}`);
  const bool = (name: string) => Z3.Bool.const(`${prefix}${name}`);
  return {
    method: str('method'),
    exempt: bool('exempt'),
    fetchMetadata: bool('fetchMetadata'),
    hasCookie: bool('hasCookie'),
    cookie: str('cookie'),
    hasToken: bool('hasToken'),
    token: str('token'),
    sessionIdentifier: str('sessionIdentifier'),
    secret: str('secret'),
    secFetchSite: str('secFetchSite'),
    origin: str('origin'),
    publicUrl: str('publicUrl'),
    peer: {
      remoteAddress: str('remoteAddress'),
      encrypted: bool('encrypted'),
      forwardedProto: str('forwardedProto'),
      forwardedHost: str('forwardedHost'),
      host: str('host'),
    },
  };
};

const symbolicHelpers = () => {
  const hmac = Z3.Function.declare(
    'hmac',
    Z3.String.sort(),
    Z3.String.sort(),
    Z3.String.sort(),
  );
  const trust = Z3.Function.declare(
    'trust',
    Z3.String.sort(),
    Z3.Int.sort(),
    Z3.Bool.sort(),
  );
  const trusted = Z3.Function.declare(
    'trusted',
    Z3.String.sort(),
    Z3.Bool.sort(),
  );
  const helpers: CsrfHelpers = {
    hmac: async (secret, input) => hmac.call(secret, input) as Str,
    originOf: uninterpreted('originOf'),
    trusted: async (origin) => trusted.call(origin) as Bool,
    trust: async (ip, hop) => trust.call(ip, hop) as Bool,
    trim: uninterpreted('trim'),
    lower: uninterpreted('lower'),
  };
  // parseTrustedOrigin() throws for 'null'
  const facts = [Z3.Not(trusted.call(S('null')) as Bool)];
  return { helpers, facts };
};

export async function proofs() {
  section('csrf: the HMAC input is injective');
  await injectivityProofs();
  section('csrf: double-submit');
  await doubleSubmitProofs();
  section('csrf: fetch-metadata');
  await fetchMetadataProofs();
}

/**
 * Two (sessionIdentifier, csrfToken) pairs never give the same input. Z3
 * proves it in one query too, but takes some seconds, so it is four steps
 * and a last one that puts them together. A string here is a list of UTF-16
 * code units, like in JavaScript.
 */
async function injectivityProofs() {
  const [p1, p2, r1, r2, s1, s2, t1, t2] = [
    'p1',
    'p2',
    'r1',
    'r2',
    's1',
    's2',
    't1',
    't2',
  ].map((name) => Z3.String.const(name));
  const [n, m] = Z3.Int.consts(['n', 'm']);
  const digits = (k: typeof n) => Z3.String.fromInt(k);

  // 1. A length in digits has no ':'
  const noColon = (k: typeof n) =>
    Z3.Implies(k.ge(0), Z3.Not(digits(k).contains(':')));
  await prove('a length in digits has no ":"', noColon(n));
  // 2. So the first ':' ends it
  const splitAtColon = Z3.Implies(
    Z3.And(
      Z3.Not(p1.contains(':')),
      Z3.Not(p2.contains(':')),
      p1.concat(':').concat(r1).eq(p2.concat(':').concat(r2)),
    ),
    Z3.And(p1.eq(p2), r1.eq(r2)),
  );
  await prove('the first ":" ends the length', splitAtColon);
  // 3. Two lengths have two different numbers in digits
  const sameDigits = Z3.Implies(
    Z3.And(n.ge(0), m.ge(0), digits(n).eq(digits(m))),
    n.eq(m),
  );
  await prove('two lengths never have the same digits', sameDigits);
  // 4. With the length known, the '|' after the session identifier is known
  const splitAtLength = Z3.Implies(
    Z3.And(
      s1.length().eq(s2.length()),
      s1.concat('|').concat(t1).eq(s2.concat('|').concat(t2)),
    ),
    Z3.And(s1.eq(s2), t1.eq(t2)),
  );
  await prove('with the length known, the rest splits one way', splitAtLength);

  const instance = (claim: Bool, from: Array<[unknown, unknown]>) =>
    Z3.substitute(claim, ...(from as never[])) as Bool;
  const [l1, l2] = [s1.length(), s2.length()];
  const rest = (s: Str, t: Str) => s.concat('|').concat(t);
  await prove(
    'two different pairs never give the same input',
    Z3.Implies(
      hmacInput(s1, t1).eq(hmacInput(s2, t2)),
      Z3.And(s1.eq(s2), t1.eq(t2)),
    ),
    {
      // The four steps above, for these strings
      assuming: [
        instance(noColon(n), [[n, l1]]),
        instance(noColon(n), [[n, l2]]),
        instance(splitAtColon, [
          [p1, digits(l1)],
          [p2, digits(l2)],
          [r1, rest(s1, t1)],
          [r2, rest(s2, t2)],
        ]),
        instance(sameDigits, [
          [n, l1],
          [m, l2],
        ]),
        splitAtLength,
      ],
    },
  );
}

async function doubleSubmitProofs() {
  const req = symbolicRequest();
  const { helpers: h } = symbolicHelpers();
  const result = await checkRequest(req, h);
  const accepted = result.eq(S(''));
  const unsafeAndChecked = Z3.And(
    Z3.Not(req.exempt),
    req.method.neq(S('GET')),
    req.method.neq(S('HEAD')),
    req.method.neq(S('OPTIONS')),
  );
  const hash = await h.hmac(
    req.secret,
    hmacInput(req.sessionIdentifier, req.token),
  );

  await prove(
    'GET, HEAD, OPTIONS and exempt requests are let through',
    Z3.Implies(Z3.Not(unsafeAndChecked), accepted),
  );
  // parseCsrfCookie(), in both ways, as steps: in one query, Z3 can take
  // long to find that `${token}|${hash}` splits at the first "|".
  const [c, t, x] = ['c', 't', 'x'].map((name) => Z3.String.const(name));
  const joined = t.concat('|').concat(x);
  const parsedCookie = parseCookie(c);
  const parsesTo = Z3.Implies(
    Z3.And(
      parsedCookie.ok,
      parsedCookie.csrfToken.eq(t),
      parsedCookie.csrfTokenHash.eq(x),
    ),
    Z3.And(
      t.neq(S('')),
      Z3.Not(t.contains('|')),
      x.neq(S('')),
      Z3.Not(x.contains('|')),
      c.eq(joined),
    ),
  );
  await prove('a cookie that parses is token, "|", hash', parsesTo);
  const firstBar = Z3.Implies(
    Z3.Not(t.contains('|')),
    joined.indexOf('|').eq(t.length()),
  );
  await prove('token, "|", hash has its first "|" after the token', firstBar);
  const noOtherBar = Z3.Implies(
    Z3.Not(x.contains('|')),
    joined.indexOf('|', t.length().add(1)).eq(-1),
  );
  await prove('and no other "|"', noOtherBar);
  const parts = Z3.And(
    joined.extract(0, t.length()).eq(t),
    joined
      .extract(t.length().add(1), joined.length().sub(t.length()).sub(1))
      .eq(x),
  );
  await prove('so it parses to the token and the hash', parts);

  // For any HMAC value: the proof does not need to know where it comes from
  const anyHash = Z3.String.const('anyHash');
  const instance = (claim: Bool) =>
    Z3.substitute(claim, [c, req.cookie], [t, req.token], [x, anyHash]) as Bool;
  await prove(
    'accepted iff the cookie is X-CSRF-Token, "|", HMAC, neither part empty or with a "|"',
    Z3.substitute(
      Z3.Implies(
        Z3.And(unsafeAndChecked, Z3.Not(req.fetchMetadata)),
        accepted.eq(
          Z3.And(
            req.hasCookie,
            req.hasToken,
            req.secret.neq(S('')),
            req.token.neq(S('')),
            Z3.Not(req.token.contains('|')),
            hash.neq(S('')),
            Z3.Not(hash.contains('|')),
            req.cookie.eq(req.token.concat('|').concat(hash)),
          ),
        ),
      ),
      [hash, anyHash],
    ) as Bool,
    { assuming: [parsesTo, firstBar, noOtherBar, parts].map(instance) },
  );

  // A cookie made for one session does not pass for another, for any HMAC
  // that has no collisions. (`hmac(k, a) = hmac(k, b)` only when a = b.)
  const other = symbolicRequest('other.');
  const sameButSession = Z3.And(
    other.method.eq(req.method),
    other.exempt.eq(req.exempt),
    other.fetchMetadata.eq(req.fetchMetadata),
    other.hasCookie.eq(req.hasCookie),
    other.cookie.eq(req.cookie),
    other.hasToken.eq(req.hasToken),
    other.token.eq(req.token),
    other.secret.eq(req.secret),
  );
  const input = hmacInput(req.sessionIdentifier, req.token);
  const otherInput = hmacInput(other.sessionIdentifier, req.token);
  const otherHash = await h.hmac(req.secret, otherInput);
  await prove(
    'a cookie of one session is refused in another',
    Z3.Implies(
      Z3.And(
        unsafeAndChecked,
        Z3.Not(req.fetchMetadata),
        sameButSession,
        req.sessionIdentifier.neq(other.sessionIdentifier),
        accepted,
      ),
      Z3.Not((await checkRequest(other, h)).eq(S(''))),
    ),
    {
      assuming: [
        // No collisions in the HMAC
        Z3.Implies(hash.eq(otherHash), input.eq(otherInput)),
        // The HMAC input is injective, proved above
        Z3.Implies(
          input.eq(otherInput),
          req.sessionIdentifier.eq(other.sessionIdentifier),
        ),
      ],
    },
  );
}

async function fetchMetadataProofs() {
  const req = symbolicRequest();
  const { helpers: h, facts } = symbolicHelpers();
  const result = await checkRequest(req, h);
  const accepted = result.eq(S(''));
  const checked = Z3.And(
    req.fetchMetadata,
    Z3.Not(req.exempt),
    req.method.neq(S('GET')),
    req.method.neq(S('HEAD')),
    req.method.neq(S('OPTIONS')),
  );
  const { secFetchSite: site, origin } = req;
  const trustedOrigin = Z3.And(origin.neq(S('')), await h.trusted(origin));

  await prove(
    'same-site and cross-site are refused unless Origin is trusted',
    Z3.Implies(
      Z3.And(
        checked,
        Z3.Or(site.eq(S('same-site')), site.eq(S('cross-site'))),
        accepted,
      ),
      trustedOrigin,
    ),
  );
  await prove(
    'any other Sec-Fetch-Site than same-origin and none is refused unless Origin is trusted',
    Z3.Implies(
      Z3.And(
        checked,
        site.neq(S('')),
        site.neq(S('same-origin')),
        site.neq(S('none')),
        accepted,
      ),
      trustedOrigin,
    ),
  );
  await prove(
    'without Sec-Fetch-Site, only a trusted or own Origin is let through',
    Z3.Implies(
      Z3.And(checked, site.eq(S('')), origin.neq(S('')), accepted),
      Z3.Or(trustedOrigin, await isOwnOrigin(req, origin, h)),
    ),
  );
  await prove(
    'Origin: null (a sandboxed page) is refused unless Sec-Fetch-Site says same-origin or none',
    Z3.Implies(
      Z3.And(
        checked,
        origin.eq(S('null')),
        site.neq(S('same-origin')),
        site.neq(S('none')),
      ),
      Z3.Not(accepted),
    ),
    { assuming: facts },
  );

  // req.protocol and req.host: from X-Forwarded-* only behind a trusted proxy
  const peer = req.peer;
  const untrustedPeer = Z3.Or(
    peer.remoteAddress.eq(S('')),
    Z3.Not(await h.trust(peer.remoteAddress, 0)),
  );
  const ownFromSocket = Z3.Or(
    Z3.And(
      req.publicUrl.neq(S('')),
      origin.eq(await h.originOf(req.publicUrl)),
    ),
    Z3.And(
      peer.host.neq(S('')),
      origin.eq(
        await h.originOf(
          (Z3.If(peer.encrypted, S('https'), S('http')) as Str)
            .concat('://')
            .concat(peer.host),
        ),
      ),
    ),
  );
  await prove(
    'from an untrusted peer, the own origins are PUBLIC_URL and the socket protocol with Host',
    Z3.Implies(
      Z3.And(
        checked,
        site.eq(S('')),
        origin.neq(S('')),
        untrustedPeer,
        accepted,
      ),
      Z3.Or(trustedOrigin, ownFromSocket),
    ),
  );
  const other = {
    ...req,
    peer: {
      ...peer,
      forwardedProto: Z3.String.const('other.forwardedProto'),
      forwardedHost: Z3.String.const('other.forwardedHost'),
    },
  };
  await prove(
    'from an untrusted peer, X-Forwarded-Proto and X-Forwarded-Host change nothing',
    Z3.Implies(untrustedPeer, result.eq(await checkRequest(other, h))),
  );

  // Searching over arbitrary proxy headers can time out. Only change the
  // forwarded host and let Z3 find an Origin accepted for just one host.
  const proxied = (forwardedHost: string) =>
    checkRequest(
      {
        ...req,
        method: S('POST'),
        fetchMetadata: Z3.Bool.val(true),
        secFetchSite: S(''),
        publicUrl: S(''),
        peer: {
          remoteAddress: S('127.0.0.1'),
          encrypted: Z3.Bool.val(false),
          host: S('localhost'),
          forwardedProto: S('https'),
          forwardedHost: S(forwardedHost),
        },
      },
      {
        ...h,
        trust: async () => Z3.Bool.val(true),
        trim: concrete((s) => s.trim()),
        lower: concrete((s) => s.toLowerCase()),
        originOf: concrete((url) => URL.parse(url)?.origin ?? ''),
      },
    );

  const first = await proxied('proxied.example');
  const second = await proxied('other.example');

  await refute(
    'behind a trusted proxy, X-Forwarded-Host changes nothing (it does, the proxy sets it)',
    first.eq(second),
    { origin, 'proxied.example': first, 'other.example': second },
  );
}
