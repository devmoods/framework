import { createRouter, setAccessTokenCookie } from '@devmoods/express-extras';

import { auth } from './auth.js';
import { deletePasskey, getPasskeys } from './passkeys.js';
import { postgres } from './setup.js';

import { live } from '../fate/live.js';

/** What the browser gets: dates are strings in JSON. */
export interface PasskeyItem {
  id: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/**
 * The passkeys of the logged-in user. They are added with the routes of
 * `PasskeyAuthProvider`, under `/auth/passkey`.
 */
export const router = createRouter();

router.use(auth.protect());

router.get('/', {}, async (): Promise<PasskeyItem[]> => {
  const passkeys = await getPasskeys(auth.useCurrentUser()!);
  return passkeys.map(({ id, createdAt, lastUsedAt }) => ({
    id,
    createdAt: createdAt.toISOString(),
    lastUsedAt: lastUsedAt?.toISOString() ?? null,
  }));
});

/**
 * Also logs out all other devices: somebody else may have added the passkey,
 * with a stolen session. In a transaction, so the passkey is still there to
 * delete when the sessions could not be ended.
 */
router.delete('/:id', { successStatus: 204 }, async (req, res) => {
  const user = auth.useCurrentUser()!;
  await postgres.transaction(async () => {
    await deletePasskey(user, String(req.params.id));
    await auth.endSessions(user.id);
  });

  try {
    // This device stays logged in
    const { token } = await auth.createSession(user);
    setAccessTokenCookie(res, token);
  } finally {
    // Last, since this device needs the new cookie to connect again: fate
    // stops the live views at a 401. Also when there is no new session, so
    // the others are out.
    live.closeStreams(user.id);
  }

  return 204;
});
