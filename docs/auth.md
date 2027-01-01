# Auth

The built-in login providers are `EmailAndPasswordAuthProvider`,
`PasswordlessAuthProvider`, `GoogleAuthProvider` and `PasskeyAuthProvider`. See
[`examples/cabins/src/api/auth.ts`](../examples/cabins/src/api/auth.ts) for the
first three, [`examples/trips/src/api/auth.ts`](../examples/trips/src/api/auth.ts)
for login with only an email, and
[`examples/dugnad/src/api/auth.ts`](../examples/dugnad/src/api/auth.ts) for
passkeys. `ChangeEmailAuthProvider` lets a logged-in user
[change email](#change-email).

## Check the config at start

`AUTH_JWT_SECRET` and `CSRF_SECRET` are only read when they are used. A server
without them starts, and gives `500` on the first login or page. Call
`auth.assertConfig()` and `assertCsrfConfig()` in `onStart` to fail at start
instead:

```ts
const app = impress({
  onStart() {
    auth.assertConfig(); // throws "AUTH_JWT_SECRET is not set"
    assertCsrfConfig(); // throws "CSRF_SECRET is not set"
  },
});
```

`manage` commands do not run `onStart`, so they work without the secrets.

An empty `AUTH_JWT_SECRET` throws when a token is made or checked.

## Sessions

A login starts a session. It is stored in the `tokenStorage`, and lives until
logout, or until it is not used for `AUTH_TOKEN_EXPIRES` seconds.

`POST /logout` redirects to `loginUrl` when the client asks for HTML, like a
form post does. Other clients, like `fetch`, get `204`. With the default CSRF
strategy, use `fetch`: a form can not send the `X-CSRF-Token` header. With
`strategy: 'fetch-metadata'` a plain form works (see [CSRF](csrf.md)).

### End all sessions of a user

`auth.endSessions(userId)` ends all sessions of one user. Use it when the
credentials of a user change, or for "log out everywhere":

```ts
await updateUser(user.id, { password: '' });
await auth.endSessions(user.id);
```

`EmailAndPasswordAuthProvider` does this by default. After
`POST /change-password` has called `onPasswordChanged` (also when it throws),
all sessions of the user are ended, so a stolen session does not survive a
password reset. The user must log in again with the new password. Pass
`endSessionsOnPasswordChange: false` to keep the sessions.

Good to know:

- With an ended session, a request gets `401`, and `POST /token/refresh`
  answers `{ token: null, user: null }`.
- Temporary tokens and OTP challenges are not touched. End them with
  `auth.endTemporaryTokens(userId)`, see
  [Temporary tokens](#temporary-tokens).
- A response that is open already, like an event stream, stays open: the session
  is only checked when a request comes in. Close them yourself, like
  `closeStreams()` in
  [`examples/dugnad/src/fate/live.ts`](../examples/dugnad/src/fate/live.ts).
- It works with any `TokenStorage`, without a scan. `endSessions` stores a new
  "session epoch" for the user under `session-epoch:<userId>`, and a session is
  only valid in the epoch it was started in. The keys of ended sessions are
  removed when they are used the next time, or when they expire.
- The auth middleware starts three reads at the same time: the session, the
  session epoch of the user, and the user (`getUserById`). `getUserById` is only
  called when the signature of the token is right and it has not expired. It is
  also called when the session has ended, or the token has an old
  `sessionTokenVersion`. Then its result is not used, and an error from it is not
  logged. The epoch is not read if the token can not be decoded or has no `uid`.
- A small race is left: a login that has checked the old password, but has not
  started its session yet when the password changes, still gets a session.

### List the sessions of a user

Let users see where they are logged in, and log out a lost phone or a shared
computer. There are no built-in routes for it. Make the ones you need:

```ts
export const router = createRouter();

router.use(auth.protect());

router.get('/', async () => {
  const sessions = await auth.listSessions(auth.useCurrentUser()!.id);
  return sessions.map((session) => ({
    ...session,
    isCurrent: session.id === auth.useSessionId(),
  }));
});

// Log out everywhere else
router.delete('/', { successStatus: 204 }, async () => {
  await auth.endSessions(auth.useCurrentUser()!.id, {
    except: auth.useSessionId(),
  });
  return 204;
});

router.delete('/:id', { successStatus: 204 }, async (req) => {
  await auth.endSession(auth.useCurrentUser()!.id, String(req.params.id));
  return 204;
});
```

- `auth.listSessions(userId)` gives the live sessions, the last started first:
  `id`, `startedAt`, `refreshedAt`, `ip` and `userAgent`.
- `auth.endSession(userId, sessionId)` ends one. It never ends the session of
  another user. It resolves to `false` when there was nothing to end.
- `auth.endSessions(userId, { except })` ends all but one. It also ends the
  sessions that are not listed. A session that has ended before does not come
  back when it is the one to keep.
- `auth.useSessionId()` is the id of the session of this request. It is
  `undefined` when nobody is logged in.

Good to know:

- `refreshedAt` is not when the session was last used. It is when it last got a
  new token: at the login, on `POST /token/refresh`, and on a request when less
  than a quarter of `AUTH_TOKEN_EXPIRES` is left. A write for each request
  would cost too much.
- `ip` and `userAgent` (up to 512 characters) are from the login, and are
  personal data. They are kept in the `tokenStorage` under `sessions:<userId>`,
  and removed when the user logs out or the session is ended. For a session that
  expires, they are removed at the next login or refresh of the user, or when
  all the listed sessions have expired. Call `auth.endSessions(userId)` when you
  delete a user.
- `auth.createSession(user, { ip, userAgent })` takes them too. Without them the
  session is listed without details.
- Only the 100 last started sessions are listed. Older ones still work.
- Sessions from before this list was added are not listed. They still work, and
  `endSessions` ends them.
- To end the session of this request, use `POST /logout`. It also clears the
  cookie.
- If you write your own `TokenStorage`, override `add()` with something atomic.
  The default is not: two first logins at the same time can leave one of them
  out of the list, and `endSessions(userId, { except })` can win over an
  `endSessions(userId)` at the same time.

## Go back to the page the user came from

A user who opens a page that needs a login should land on that page after it,
and not on the front page. The path is sent along as `next`:

- `auth.protect()` and `auth.middleware()` redirect a page to
  `${loginUrl}?next=/bookings/12` (encoded) when nobody is logged in. Set
  `loginUrl` in `createAuth()` to your login page. The default is `/`. There is
  no `next` for the front page, for a form post, or for a user who is logged in
  but has no access. The login page keeps the `next` it has.
- `GET /google/login?next=/bookings/12` goes there after the login.
- `POST /passwordless/request-token` takes `next` in the body, and gives it to
  `onLoginRequest` as the last argument. Put it in the link in the email:

  ```ts
  PasswordlessAuthProvider<User>({
    getUserByEmail,
    async onLoginRequest(user, challengeId, temporaryToken, otp, next) {
      const search = new URLSearchParams({ next });
      await sendEmail(
        user.email,
        `${config.PUBLIC_URL}/login/${temporaryToken}?${search}`,
      );
    },
  });
  ```

- `POST /passwordless/login` takes `next` in the body too. It is only used when
  the client asks for HTML, and then the answer is a redirect.

All other logins answer with a token, also when `fetch` calls
`/passwordless/login`. There the login page goes to `next` itself. Always check it
with `getSafeNext()`, or somebody can make a link to your login page that ends on
another site:

```ts
import { getSafeNext } from '@devmoods/express-extras/client';

const search = new URLSearchParams(window.location.search);
window.location.assign(getSafeNext(search.get('next')));
```

`getSafeNext()` gives the path, or `/` when it is missing, longer than 2048
characters or not a path on this site. The routes above use it too. On the
server, import it from `@devmoods/express-extras`. See
[`examples/cabins/src/frontend/auth`](../examples/cabins/src/frontend/auth) for
login pages that keep `next`.

## Change email

`ChangeEmailAuthProvider` lets a logged-in user change email. It takes a code
from the address the user has now, and one from the new address. So a stolen
session is not enough to take over the account, and a typo in the new address
does not lock the user out. It works with all the login providers:

```ts
ChangeEmailAuthProvider<User>({
  async onEmailChangeRequest(user, { newEmail, currentEmailOtp, newEmailOtp }) {
    // Always, also when the new address has another account
    await sendEmail(
      user.email,
      `Your code to change email: ${currentEmailOtp}`,
    );

    if (await getUserByEmail(newEmail)) {
      await sendEmail(newEmail, 'You already have an account. Log in with it.');
    } else {
      await sendEmail(newEmail, `Your code for this address: ${newEmailOtp}`);
    }
  },
  async onEmailChanged(user, newEmail) {
    await updateUser(user.id, { email: newEmail });
  },
});
```

1. `POST /change-email-request` with `{ email }` calls `onEmailChangeRequest`
   and answers `202` with `{ challengeId }`.
2. `POST /change-email` with `{ challengeId, currentEmailOtp, newEmailOtp }`
   calls `onEmailChanged`. A wrong or old code gives `400`.

After `onEmailChanged` (also when it throws), all sessions, temporary tokens
and OTP challenges of the user are ended, so an old login link in the old inbox
does not work. When it did not throw, the client gets a new session, with the
same answer as a login (`201` and `{ token }`), and `onUserLoggedIn` is called.

Good to know:

- `newEmail` is what the user wrote. Check it and write it the same way as at
  signup (like lower case) in both hooks. For something that is not an email,
  throw `BadRequest()` in `onEmailChangeRequest`.
- Have a unique index on the email. Somebody else can take the address between
  the two requests, and then `onEmailChanged` must throw.
- The codes work for `AUTH_OTP_EXPIRES` seconds, and `AUTH_OTP_MAX_ATTEMPTS`
  wrong tries of a code.
- Put a rate limit on `/change-email-request`, by user and by the new address.
  Else somebody can fill an inbox with codes, or ask for new codes until a
  guess is right. See
  [`examples/trips/src/api/index.ts`](../examples/trips/src/api/index.ts).
- A user who can not read the old inbox can not change email this way. After
  you have checked who it is, change it by hand, and call `auth.endSessions()`
  and `auth.endTemporaryTokens()`.
- A small race is left: a login link or code that is asked for with the old
  address, and made while the change is saved, can still work.
- The new address is proved, so mark it as verified in `onEmailChanged` if your
  app keeps that.
- A Google account that is connected to the user still logs in after the change,
  also when it has the old address. Remove the Google id in `onEmailChanged` if
  your app does not want that.
- The [passkeys](#passkeys) of the user also still log in after the change.
  Delete them in `onEmailChanged` if your app does not want that.

## Google login

`GET /google/login` redirects to Google, and Google sends the browser back to
`redirectUri` (default `${PUBLIC_URL}/api/v1/auth/google/callback`). The login
only works in the browser that started it:

- `/google/login` sets a `google_login` cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` in production) on the path of `redirectUri`. It holds a hash of
  `state`, the PKCE `code_verifier` and `next`, and lives for
  `AUTH_TEMP_TOKEN_EXPIRES` seconds.
- The callback clears the cookie, and gives `401 Invalid state` if the cookie
  is missing or does not match `state`.

So `redirectUri` must be on the same host as `/google/login`, and the cookie
parser in `before()` must be on (`cookies: true`, the default). A login works
once: start a new one after an error. If you start a login in two tabs, only
the last one works.

With `?next=`, the user goes to that page after the login, see
[Go back to the page the user came from](#go-back-to-the-page-the-user-came-from).

When the user says no at Google, or Google sends another error, the browser goes
to `loginUrl` with `?error=google_login`, and `next` if there was one. Show a
message there. The error from Google is in the log.

With `AUTH_COOKIE_SAME_SITE=strict` (the default), the callback answers a browser
with `200` and a small page that sends it on, and not with a redirect. The browser
does not send a `strict` cookie on a redirect that comes from Google, so the user
would look logged out on the first page. With `lax` or `none` it is a `302`.

## Passkeys

`PasskeyAuthProvider` logs in with a passkey (WebAuthn): a face, a fingerprint,
the PIN of the device or a security key. It takes no email and no code, and a
passkey does not work on a fake site. Keep another provider next to it: a user
must be logged in to add a passkey, and needs a way in when the device is lost.

Install the package that checks the signatures:

```bash
pnpm add @simplewebauthn/server
```

Add a table:

```sql
CREATE TABLE passkeys (
  id text primary key,
  user_id uuid not null references users (id) on delete cascade,
  public_key text not null,
  counter bigint not null,
  transports text[] not null,
  created_at timestamptz not null default now()
);

CREATE INDEX passkeys_user_id ON passkeys (user_id);
```

And the provider:

```ts
PasskeyAuthProvider<User>({
  rpName: 'My app',
  getAccountName: (user) => user.email,
  getPasskeys: (user) =>
    postgres.all<{ id: string; transports: string[] }>(
      sql`SELECT id, transports FROM passkeys WHERE user_id = ${user.id}`,
    ),
  getPasskey: (id) =>
    postgres.first<StoredPasskey>(sql`
      SELECT id, user_id AS "userId", public_key AS "publicKey", counter
      FROM passkeys
      WHERE id = ${id}
    `),
  async savePasskey(user, passkey) {
    // Needed with password signup, see "Unverified accounts"
    if (!user.isEmailVerified) {
      throw Forbidden('Verify your email first');
    }
    await postgres.query(sql`
      INSERT INTO passkeys ${sql.spreadInsert({
        id: passkey.id,
        user_id: user.id,
        public_key: passkey.publicKey,
        counter: passkey.counter,
        transports: passkey.transports,
      })}
    `);
  },
  async onPasskeyUsed(passkey, counter) {
    // The highest, since two logins can come at once
    const { rowCount } = await postgres.query(sql`
      UPDATE passkeys
      SET counter = greatest(counter, ${counter})
      WHERE id = ${passkey.id}
    `);
    if (rowCount === 0) {
      // Deleted during this login
      throw Unauthorized('Passkey not found');
    }
  },
});
```

In the browser, `createPasskey()` and `getPasskey()` from
`@devmoods/express-extras/client` ask the user. `post()` stands for your own
function that sends JSON with the CSRF token, and gives the JSON of the answer:

```ts
import {
  createPasskey,
  getPasskey,
  supportsPasskeys,
} from '@devmoods/express-extras/client';

// On a page for logged-in users
async function addPasskey() {
  const options = await post('/auth/passkey/register-options');
  await post('/auth/passkey/register', await createPasskey(options));
}

// On the login page
async function logInWithPasskey() {
  const options = await post('/auth/passkey/login-options');
  await post('/auth/passkey/login', await getPasskey(options));
}
```

Hide the buttons when `supportsPasskeys()` is `false`. Both functions reject
with a `DOMException` named `NotAllowedError` when the user says no.

Good to know:

- A passkey belongs to a domain, `rpId`. The default is the host of
  `PUBLIC_URL`. When it changes, all passkeys stop working. For more than one
  subdomain, set `rpId` to the parent domain and list the `origins`.
- The passkey also holds a hash of the user id, and a login must match it. So
  passkeys stop working for users who get a new id.
- It needs Chrome 129, Firefox 119 or Safari 18.4, or newer.
  `supportsPasskeys()` is `false` in older ones.
- Browsers only allow passkeys on HTTPS and on `localhost`, not on an IP
  address.
- The user has 5 minutes to answer the browser, and each answer works once.
- `POST /passkey/login-options` needs no login, and stores a challenge for those 5
  minutes. Limit it by IP, like
  [`examples/dugnad/src/api/index.ts`](../examples/dugnad/src/api/index.ts).
  Each time `MemoryTokenStorage` saves or consumes a challenge, it also
  checks up to two entries for expired tokens.
  Expired challenges can stay in memory while the store is idle. Use
  `RedisTokenStorage` to share challenges across processes.
- The device must check the user (`userVerification: 'required'`), so a security
  key needs a PIN.
- The library has no routes to list and delete passkeys. Make them in your app,
  like in
  [`examples/dugnad/src/api/passkeysRouter.ts`](../examples/dugnad/src/api/passkeysRouter.ts).
  To delete a passkey does not end any sessions. Call
  `auth.endSessions(user.id)` too, like dugnad does. Else somebody with a stolen
  session stays logged in, and can add a new one.
- `auth.endSessions()` and a password reset do not delete passkeys. Somebody
  with a stolen session can add one, and get in again later. So send an email
  when a passkey is added, like dugnad does, and let the user see and delete
  them.
- A counter that does not go up means that a security key may be copied: the
  login gets `401`, and the log says why. Most phones and password managers
  always say `0`, and that is allowed.

`createTestPasskeys()` from `@devmoods/express-extras/vitest` is a device with
passkeys for your tests. See
[`examples/dugnad/src/__tests__/passkeys.test.ts`](../examples/dugnad/src/__tests__/passkeys.test.ts).

## Unverified accounts

Somebody can sign up with the email of another person and a password, and wait
for the real owner to log in. If your app has password signup, take the account
back when the owner proves the address:

```ts
async function claimAccount(user: User): Promise<void> {
  if (user.isEmailVerified) {
    return;
  }
  // In this order: no new sessions with the old password, then end the ones
  // that are there. Verified last, so a failure is done again next time.
  await updateUser(user.id, { password: '' });
  await auth.endSessions(user.id);
  await markUserEmailAsVerified(user.id);
}

PasswordlessAuthProvider({
  onEmailProved: claimAccount,
  // ...
});
```

- `PasswordlessAuthProvider` calls `onEmailProved` after the token or OTP is
  checked, and before the session is made, so `endSessions` does not end the
  new one. The user is loaded again after it.
- `claimAccount` does not delete passkeys. With `PasskeyAuthProvider`, throw
  `Forbidden()` in `savePasskey` until the address is verified, so there are none
  to delete.
- `GoogleAuthProvider` has no such hook. Call `claimAccount` in
  `getOrCreateUserFromUserIdentifier` when you connect an account that has the
  same email.
- A password reset also proves the address. Mark the email as verified in
  `onPasswordChanged`, after you have saved the password and called
  `endSessions`. Else the next login by email removes the new password.
- The link for `POST /verify-email` keeps the password and the sessions, and
  `claimAccount` does nothing after it. Ask the user to confirm that they made
  the account before you send the request. This is also needed when your app
  requires email verification.
- Tokens and codes that are already sent still work when you change the email
  of a user yourself, and then an old token proves the wrong address. Use
  [`ChangeEmailAuthProvider`](#change-email), which ends them, or call
  `auth.endTemporaryTokens(user.id)` after the change.

## Unknown emails

`POST /login`, `/verify-email-request`, `/reset` and
`/passwordless/request-token` answer the same for an unknown email as for a
known one (but see the error cases below). So nobody can tell from the answer
if an email has an account.

They also wait before they answer, so the time does not tell either: until
0.5 s after the request came in, and at least 0.2 s. The wait is skipped when
`NODE_ENV` is `test`. A hook that takes longer than 0.3 s, like an
`onLoginRequest` that sends the email itself, still makes known emails
slower.

### Errors in `login` of `EmailAndPasswordAuthProvider`

`POST /login` answers `401` with `Invalid email or password`, and logs a `warn`,
when:

- `verifyPassword` throws because the password is wrong, or the stored one is
  empty or not a bcrypt or argon2 hash. Let the error through.
- `login` throws a `DoesNotExistError` from `@devmoods/postgres`, or returns
  `null`. Do this for an unknown email.
- `login` or `onUserLoggedIn` throws another error that `errorHandler()` answers
  with a 4xx, like `Unauthorized()` or `Forbidden()`. An `IntegrityError` is not
  one of them here.

All other errors go to your error handler. With `errorHandler()`, a database or
`tokenStorage` that is down gives a `500` with an empty `detail`, and is logged
as an error. A query that breaks a constraint gives a `409`.

So do not throw a plain `Error` for an unknown email, and do not read
`user.password` when there is no user. Both give a `500`, which shows that the
email has no account:

```ts
EmailAndPasswordAuthProvider<User>({
  async login(email, verifyPassword) {
    const user = await findUserByEmail(email); // null when there is none
    if (!user) {
      return null;
    }
    await verifyPassword(user.password);
    return user;
  },
});
```

`/verify-email-request` and `/reset` use `login` too. They answer `202` also when
something is down, and log the error. `/verify-email` answers `401` then.

### Many logins at once

`verifyPassword` and `hashPassword()` are slow on purpose. Do not call them in a
`postgres.transaction()` or after `withTransaction()`: the transaction holds a
database connection while they run. With many logins at once, other requests that
need the database must wait. Hash the password first, and then start the
transaction.

They run in the thread pool of Node, which also reads files. So one process runs
at most one fewer than `UV_THREADPOOL_SIZE` of them at once (at least one). That
is three with the default size of four. The others wait for their turn.

An unknown email has no password to check, so it does not wait. When the wait and
the check take longer than 0.3 s together, known emails answer slower than
unknown ones. A low [rate limit](rate-limiting.md) for logins by IP address makes
it harder for one client to fill the queue.

### Errors in `onLoginRequest`

When `onLoginRequest` throws, `/passwordless/request-token` answers with the
error (`500`, or the status of an HTTP error) for a known email, and `202` for
an unknown one. So a failing mail server
also shows which emails have an account. The error is not hidden, so the
user knows to ask again.

Send the email in a job, or make a user for every email, like
`getOrCreateUserByEmail` in
[`examples/dugnad/src/api/users.ts`](../examples/dugnad/src/api/users.ts).

## Temporary tokens

`auth.createTemporaryToken(user, { purpose })` makes a token for one thing. It
only works where the same purpose is asked for:

```ts
const token = await auth.createTemporaryToken(user, { purpose: 'invite' });
await auth.verifyTemporaryToken(token, user, { purpose: 'invite' });
```

The built-in providers use these purposes:

- `password-reset`: `POST /change-password`
- `verify-email`: `POST /verify-email`
- `passwordless-login`: `POST /passwordless/login`
- `google-login`: the `state` of the Google login (see
  [Google login](#google-login))

A token without a purpose works for all of them, so a link with it can also
change the password. Always set a purpose on tokens you make yourself.

Without `purpose`, `verifyTemporaryToken` only takes tokens without one.
`verifyTemporaryToken(token, user, false)` is the same as `{ consume: false }`.

`auth.endTemporaryTokens(userId)` ends all temporary tokens and OTP challenges
of a user, like login links that are not used yet. Sessions are kept. It works
like `endSessions`, with an epoch stored under `token-epoch:<userId>`.

The routes take tokens up to 512 characters.
