# SMT proofs (Z3)

Proofs with [Z3](https://github.com/Z3Prover/z3) of how express-extras decides
on a request, and of what its Redis Lua scripts do:

| Code                                                                       | Model              |
| -------------------------------------------------------------------------- | ------------------ |
| `checkRequest()` in `csrf.ts`, both strategies, with `getOwnOrigins()`     | `csrf.ts`          |
| `resolveClientIp()`, `resolveProtocol()`, `resolveHost()`, subnet checks   | `trust-proxy.ts`   |
| `consumeScript` in `rate-limit.ts`, and the `Retry-After` header           | `rate-limit.ts`    |
| `COMPARE_AND_SWAP_SCRIPT` in `auth/tokenStorage.ts`, from `compareAndSwap` | `token-storage.ts` |

The job scripts in `redis-jobs.ts` have a Quint model in
[specs/jobs](../jobs), with every order of steps between workers.

## Run it

```sh
specs/smt/check.sh                  # typecheck and prove, about 2 s, no services
specs/smt/check.sh conformance      # needs pnpm run build and Redis
```

CI runs `typecheck prove conformance` on each push. Z3 comes from the
`z3-solver` package on npm (WebAssembly), so there is nothing to install.

## How it works

A model is a TypeScript function that builds Z3 terms from the inputs of the
code, branch for branch. What the code calls (an HMAC, `URL.parse()`,
`trim()`, the `trust proxy` function) is a helper the caller gives:

- `prove`: the helpers are uninterpreted functions, so a proof holds for any
  HMAC, URL parser and `trust proxy` function. A proof asks Z3 for inputs
  where the property is false, and must get `unsat`.
- `refute`: a property that is false as #240 wrote it, next to the proof of
  the right one. Z3 must find a counterexample, and the check prints it.
- `conformance`: the inputs are values, picked by
  [fast-check](https://fast-check.dev), and the helpers are the real
  functions. The real code from `dist/` gets the same inputs, and the Lua
  scripts run on Redis. The model and the code must give the same result. So
  when the code changes and the model does not, this fails.

A model checks a model. The conformance check ties it to the code, but only
on the inputs it tries.

## What is proved

`csrf.ts`:

- The input of the HMAC,
  `${sessionIdentifier.length}:${sessionIdentifier}|${csrfToken}`, is
  injective: two different pairs never give the same input. In five steps, as
  one query takes Z3 some seconds.
- `GET`, `HEAD`, `OPTIONS` and exempt requests are let through.
- `double-submit` lets a request through iff the cookie is the
  `X-CSRF-Token`, a `|` and the HMAC, neither part empty or with a `|`. A
  cookie of one session is refused in another, for an HMAC without
  collisions.
- `fetch-metadata`: `same-site`, `cross-site` and any other `Sec-Fetch-Site`
  than `same-origin` and `none` is refused unless `Origin` is trusted.
  Without `Sec-Fetch-Site`, only a trusted or own `Origin` is let through.
  `Origin: null` is refused unless `Sec-Fetch-Site` is `same-origin` or
  `none`.
- With `trustProxy`: from a peer that is not trusted, the own origins are
  `PUBLIC_URL` and the protocol of the socket with `Host`, and
  `X-Forwarded-Proto` and `X-Forwarded-Host` change nothing.
- For a trusted proxy, Z3 finds an `Origin` accepted for only one of two
  requests that differ only in `X-Forwarded-Host`. This counterexample uses
  the real string and URL helpers on fixed headers.

`trust-proxy.ts`:

- `resolveClientIp()` gives the rightmost entry of `X-Forwarded-For` that is
  not trusted at its hop, or the first entry when all are trusted, for any
  number of entries and any `trust proxy` function. Proved with a loop
  invariant. The unrolled model, which the conformance check runs, gives the
  same for up to 6 entries.
- From a peer that is not trusted, the three functions give the remote
  address, the protocol of the socket and `Host`, for any `X-Forwarded-*`.
- With fixed address rules, reusing the last peer's result gives the same
  answer as checking again. Each call keeps that property for the next one.
  The conformance check compares a rule set used across requests with fresh
  checks in the model.
- On 32- and 128-bit numbers: an IPv4 rule matches `a.b.c.d` iff the rule
  `::ffff:` + it, with 96 more bits of prefix, matches `::ffff:a.b.c.d`. And
  an IPv6 rule matches the mapped addresses of one IPv4 subnet, or none. So
  Node's `BlockList`, which checks IPv4 addresses against IPv6 rules and the
  other way round, is right to. The conformance check runs
  `compileTrustProxy()` with the address in five forms.

`rate-limit.ts`:

- An invariant: at most `max` requests are let through in a window (from the
  first request until the key expires). A run of the script, time, and a key
  that loses its expiry keep it.
- A refused request changes neither the count nor an expiry the key has. A
  key without an expiry gets the window, and keeps its count.
- A refused request gets `Retry-After` of at least 1, and at most the window
  when all workers use the same window.

`token-storage.ts`:

- It returns 1 iff `GET KEYS[1] == ARGV[1]`, and changes the key only then. A
  missing key is never changed. With a value it sets it and keeps the TTL;
  without one it deletes the key.

## What it found

- `trustProxy: '::ffff:10.0.0.0/104'` threw a `RangeError` from Node, and
  `10.0.0.0/8x` was read as `10.0.0.0/8`. Now the first is `10.0.0.0/8`, and
  a bad prefix throws `Invalid trustProxy subnet`.
- The HMAC gets its input as UTF-8, where each lone surrogate is U+FFFD. Two
  session identifiers with one, like `'\uD800'` and `'\uDC00'`, had the same
  tokens. A `sessionIdentifier` with a lone surrogate throws now. Headers and
  cookies have none: Node reads headers as Latin-1.

And four properties in #240 are false as written (the `refute`s):

- "Rejected requests do not modify the TTL": the script gives a key that has
  lost its expiry the window first, also when it then refuses the request.
  Else a key at `max` without an expiry would refuse all requests for good.
- "`resolveClientIp` never returns a spoofed left-hand address": when all
  entries are trusted, it gives the first one, which a client with a trusted
  address can write itself. Express does the same. See
  [Client IP](../../docs/client-ip.md).
- "`COMPARE_AND_SWAP_SCRIPT` returns 1 iff it mutated the key": it returns 1
  iff it wrote. A `SET` of the value the key has changes nothing.
- `ttlMs > 0` for each refused request: Redis gives a `PTTL` of 0 in the last
  ms before a key expires. `Math.max(1, ...)` makes `Retry-After` 1 then.

## What it leaves out

- Strings are lists of UTF-16 code units, like in JavaScript.
- A header is a string. Node joins repeated `X-Forwarded-*` headers with
  `, `. `''` is a missing header: the code treats both the same.
- `parseForwardedFor()`, `normalizeIp()` and `BlockList` are not in the
  models, only in the conformance check.
- Redis runs a script at once, with no other command in between. The models
  have the key types the code writes: only the script and `PERSIST` change a
  rate limit key, and a token key holds a string.
- Fixed bounds where it says so: the unrolled `resolveClientIp()` (6
  entries), and the inputs of the conformance check.

## Change a model

Change the model with the code: the conformance check fails when they
differ. A failing proof prints the counterexample, a failing conformance
case the input fast-check shrank it to, and its seed. Set `RUNS` for more
cases in the checks without Redis (the default is 100).
