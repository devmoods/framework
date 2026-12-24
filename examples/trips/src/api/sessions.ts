import { createRouter } from '@devmoods/express-extras';
import { type } from 'arktype';

import { auth } from './auth.js';

export const router = createRouter();

const session = type({
  id: 'string',
  startedAt: 'string',
  'ip?': 'string',
  'userAgent?': 'string',
  isCurrent: 'boolean',
});

export type Session = typeof session.infer;

router.use(auth.protect());

router.get('/', { response: session.array() }, async () => {
  const sessions = await auth.listSessions(auth.useCurrentUser()!.id);
  return sessions.map(({ id, startedAt, ip, userAgent }) => ({
    id,
    startedAt: startedAt.toISOString(),
    ip,
    userAgent,
    isCurrent: id === auth.useSessionId(),
  }));
});

/** All but the one of this request. */
router.delete('/', { successStatus: 204 }, async () => {
  await auth.endSessions(auth.useCurrentUser()!.id, {
    except: auth.useSessionId(),
  });
  return 204;
});

router.delete(
  '/:id',
  { params: type({ id: 'string' }), successStatus: 204 },
  async ({ params }) => {
    await auth.endSession(auth.useCurrentUser()!.id, params.id);
    return 204;
  },
);
