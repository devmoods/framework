# Auth

The built-in providers are `EmailAndPasswordAuthProvider`,
`PasswordlessAuthProvider` and `GoogleAuthProvider`. See
[`examples/cabins/src/api/auth.ts`](../examples/cabins/src/api/auth.ts) for all
three, and [`examples/trips/src/api/auth.ts`](../examples/trips/src/api/auth.ts)
for login with only an email.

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
await updateUser(user.id, { email: newEmail });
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
- Temporary tokens and OTP challenges are not touched.
- It works with any `TokenStorage`, without a scan. `endSessions` stores a new
  "session epoch" for the user under `session-epoch:<userId>`, and a session is
  only valid in the epoch it was started in. The keys of ended sessions are
  removed when they are used the next time, or when they expire.
- The auth middleware reads the epoch on every request with a token, so it does
  one more `tokenStorage.get`. It reads the epoch and the session at the same
  time, so it does not wait longer for the storage.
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

## Google login

`GET /google/login` redirects to Google, and Google sends the browser back to
`redirectUri` (default `${PUBLIC_URL}/api/v1/auth/google/callback`). The login
only works in the browser that started it:

- `/google/login` sets a `google_login` cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` in production) on the path of `redirectUri`. It holds a hash of
  `state` and the PKCE `code_verifier`, and lives for
  `AUTH_TEMP_TOKEN_EXPIRES` seconds.
- The callback clears the cookie, and gives `401 Invalid state` if the cookie
  is missing or does not match `state`.

So `redirectUri` must be on the same host as `/google/login`, and the cookie
parser in `before()` must be on (`cookies: true`, the default). A login works
once: start a new one after an error. If you start a login in two tabs, only
the last one works.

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
- Tokens and codes that are already sent still work when the email of a user
  changes. Do not change it before the new address is proved, or an old token
  proves the wrong address.

## Unknown emails

`POST /login`, `/verify-email-request`, `/reset` and
`/passwordless/request-token` answer the same for an unknown email as for a
known one (but see the error case below). So nobody can tell from the answer
if an email has an account.

They also wait before they answer, so the time does not tell either: until
0.5 s after the request came in, and at least 0.2 s. The wait is skipped when
`NODE_ENV` is `test`. A hook that takes longer than 0.3 s, like an
`onLoginRequest` that sends the email itself, still makes known emails
slower.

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

The routes take tokens up to 512 characters.
