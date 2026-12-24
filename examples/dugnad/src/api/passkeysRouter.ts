import { createRouter, NotFound } from '@devmoods/express-extras';

import { auth } from './auth.js';
import { deletePasskey, getPasskeys } from './passkeys.js';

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

router.delete('/:id', { successStatus: 204 }, async (req) => {
  if (!(await deletePasskey(auth.useCurrentUser()!, String(req.params.id)))) {
    throw NotFound('The passkey is deleted already');
  }
  return 204;
});
