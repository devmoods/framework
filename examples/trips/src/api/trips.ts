import { createHash, randomBytes } from 'node:crypto';

import { config } from '@devmoods/config';
import {
  Conflict,
  Forbidden,
  getLogger,
  NotFound,
  sql,
} from '@devmoods/express-extras';
import { createRouter } from '@devmoods/express-extras/hono';
import { type } from 'arktype';

import { auth } from './auth.js';
import { postgres } from './setup.js';
import { isMember, sync } from './sync.js';

/**
 * Who is on a trip is not synced. It decides who may sync at all, so only
 * the server writes it, and the client needs to be online to change it.
 */

const logger = getLogger();

export const router = createRouter();

const INVITE_DAYS = 14;

const trip = type({
  id: 'string',
  name: 'string',
  role: "'owner' | 'member'",
  members: type({
    id: 'string',
    name: 'string',
    role: "'owner' | 'member'",
  }).array(),
});

export type Trip = typeof trip.infer;

router.use(auth.protect());

router.get('/', { response: trip.array() }, async () => {
  const user = auth.useCurrentUser()!;
  return postgres.all<Trip>(sql`
    SELECT
      trips.id,
      trips.name,
      mine.role,
      json_agg(
        json_build_object(
          'id', users.id,
          'name', users.name,
          'role', members.role
        )
        ORDER BY members.role DESC, members.joined_at, users.id
      ) AS members
    FROM trip_members mine
    JOIN trips ON trips.id = mine.trip_id AND trips.deleted_at IS NULL
    JOIN trip_members members ON members.trip_id = mine.trip_id
    JOIN users ON users.id = members.user_id
    WHERE mine.user_id = ${user.id}
    GROUP BY trips.id, mine.role
    ORDER BY trips.created_at
  `);
});

const tripParams = type({ tripId: 'string.uuid' });

const hash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/**
 * For changes in who is on the trip. One at a time, so nobody makes or uses an
 * invitation while they are being removed.
 *
 * Do not write through the sync engine in here: it locks its own row first, and
 * then the trip.
 */
function withTripLock<T>(tripId: string, change: () => Promise<T>) {
  return postgres.transaction(async () => {
    const locked = await postgres.first(sql`
      SELECT 1 FROM trips WHERE id = ${tripId} AND deleted_at IS NULL FOR UPDATE
    `);
    if (!locked) {
      throw NotFound('There is no such trip');
    }
    return change();
  });
}

async function requireMember(tripId: string) {
  const user = auth.useCurrentUser()!;
  if (!(await isMember(tripId, user.id))) {
    throw NotFound('There is no such trip');
  }
  return user;
}

router.post(
  '/:tripId/invites',
  {
    params: tripParams,
    response: type({ url: 'string', expiresAt: 'string' }),
    successStatus: 201,
  },
  async ({ params }) => {
    const token = randomBytes(24).toString('base64url');

    const { expires_at: expiresAt } = await withTripLock(
      params.tripId,
      async () => {
        const user = await requireMember(params.tripId);
        return postgres.get<{ expires_at: Date }>(sql`
          INSERT INTO trip_invites (token_hash, trip_id, created_by, expires_at)
          VALUES (
            ${hash(token)},
            ${params.tripId},
            ${user.id},
            now() + make_interval(days => ${INVITE_DAYS})
          )
          RETURNING expires_at
        `);
      },
    );

    return [
      201,
      {
        url: `${config.PUBLIC_URL}/join/${token}`,
        expiresAt: expiresAt.toISOString(),
      },
    ];
  },
);

router.delete(
  '/:tripId/members/:userId',
  { params: type({ tripId: 'string.uuid', userId: 'string.uuid' }) },
  async ({ params: { tripId, userId } }) => {
    const user = await requireMember(tripId);

    const roles = await postgres.all<{ user_id: string; role: string }>(sql`
      SELECT user_id, role FROM trip_members WHERE trip_id = ${tripId}
    `);
    const roleOf = (id: string) =>
      roles.find((row) => row.user_id === id)?.role;

    if (userId !== user.id && roleOf(user.id) !== 'owner') {
      throw Forbidden('Only the owner can remove others');
    }
    if (roleOf(userId) === undefined) {
      throw NotFound('There is no such member');
    }
    if (roleOf(userId) === 'owner') {
      throw Conflict('The owner can not leave. Delete the trip instead.');
    }

    // First, so all of it can be tried again if something fails. An offline
    // device can give them something later. Then nobody brings it, as far as
    // the app shows, since they are not a member.
    await unassign(tripId, userId);

    await withTripLock(tripId, async () => {
      await postgres.query(sql`
        DELETE FROM trip_members
        WHERE trip_id = ${tripId} AND user_id = ${userId}
      `);
      // They know the links that are out there, and could join again
      await postgres.query(
        sql`DELETE FROM trip_invites WHERE trip_id = ${tripId}`,
      );
    });

    logger.info('member removed', { tripId, userId, by: user.id });

    return 204;
  },
);

/**
 * What they should bring is up for grabs again. Written through the engine,
 * so it reaches the devices of the others.
 */
async function unassign(tripId: string, userId: string) {
  const items = await postgres.all<{ id: string }>(sql`
    SELECT id FROM items
    WHERE trip_id = ${tripId}
      AND assignee_id = ${userId}
      AND deleted_at IS NULL
  `);
  if (items.length === 0) {
    return;
  }
  await sync.apply(
    tripId,
    items.map(({ id }) => ({
      entity: 'items',
      id,
      op: 'update' as const,
      data: { assigneeId: null },
    })),
    { userId },
  );
}

export const invitesRouter = createRouter();

interface InviteRow {
  trip_id: string;
  trip_name: string;
  invited_by: string;
}

/** The token is the secret, so there is nothing more to check. */
async function getInvite(token: string) {
  const invite = await postgres.first<InviteRow>(sql`
    SELECT
      trips.id AS trip_id,
      trips.name AS trip_name,
      users.name AS invited_by
    FROM trip_invites
    JOIN trips ON trips.id = trip_invites.trip_id
    JOIN users ON users.id = trip_invites.created_by
    WHERE trip_invites.token_hash = ${hash(token)}
      AND trip_invites.expires_at > now()
      AND trips.deleted_at IS NULL
  `);
  if (!invite) {
    throw NotFound('The invitation is too old or does not exist');
  }
  return invite;
}

invitesRouter.get(
  '/:token',
  { response: type({ tripName: 'string', invitedBy: 'string' }) },
  async ({ params }) => {
    const invite = await getInvite(params.token);
    return { tripName: invite.trip_name, invitedBy: invite.invited_by };
  },
);

invitesRouter.post(
  '/:token/accept',
  { response: type({ tripId: 'string' }) },
  auth.protect(),
  async ({ params }) => {
    const user = auth.useCurrentUser()!;
    const { trip_id: tripId } = await getInvite(params.token);
    await withTripLock(tripId, async () => {
      // Again, now that nobody can take it away
      await getInvite(params.token);
      await postgres.query(sql`
        INSERT INTO trip_members (trip_id, user_id, role)
        VALUES (${tripId}, ${user.id}, 'member')
        ON CONFLICT DO NOTHING
      `);
    });
    logger.info('member joined', { tripId, userId: user.id });
    return { tripId };
  },
);
