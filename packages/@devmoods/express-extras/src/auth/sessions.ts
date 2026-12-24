import { randomUUID } from 'node:crypto';

import { type AuthSession, type TokenStorage } from './types.js';

type MaybePromise<T> = T | Promise<T>;

/**
 * A session belongs to the session epoch of its user at the time it was
 * started, and the tokens carry it as `se`. `endSessions` starts a new epoch,
 * which ends all sessions of the older ones (and the sessions from before
 * there was an epoch) without having to find them in the storage.
 *
 * An epoch is a UUID. When one session is kept, it is
 * `<uuid>:<UUID of the epoch of the kept session>:<id of the kept session>`,
 * where the second part is empty for a session from before there was an epoch.
 */
const parseSessionEpoch = (epoch: string) => {
  const [id, keptEpochId = '', ...keptSessionId] = epoch.split(':');
  // Last, since it comes from the caller and could have a `:` in it
  return { id, keptEpochId, keptSessionId: keptSessionId.join(':') };
};

const getEpochId = (epoch: unknown) =>
  typeof epoch === 'string' ? parseSessionEpoch(epoch).id : '';

/** Whether a session with `tokenEpoch` in its token is live in `epoch`. */
export function isInSessionEpoch(
  sessionId: string,
  tokenEpoch: unknown,
  epoch: string | null,
) {
  if ((tokenEpoch ?? null) === epoch) {
    return true;
  }
  if (epoch === null) {
    return false;
  }
  const { keptEpochId, keptSessionId } = parseSessionEpoch(epoch);
  return keptSessionId === sessionId && keptEpochId === getEpochId(tokenEpoch);
}

/**
 * The epoch after `current`, which only `keptSessionId` survives. If that
 * session is not live in `current`, it is not live in the new one either.
 */
export function createNextSessionEpoch(
  keptSessionId: string,
  current: string | null,
) {
  const previous = current === null ? null : parseSessionEpoch(current);
  // A session that is kept again still has the epoch it was started in
  const keptEpochId =
    previous?.keptSessionId === keptSessionId
      ? previous.keptEpochId
      : (previous?.id ?? '');
  return `${randomUUID()}:${keptEpochId}:${keptSessionId}`;
}

/**
 * Change the value of `key` with no change of others lost. `change` gets the
 * stored value, and returns the new one, or the same one to do nothing.
 *
 * It ends: a write only fails when another call has changed the value.
 */
export async function updateStored(
  tokenStorage: TokenStorage,
  key: string,
  expiresInSeconds: number,
  change: (current: string | null) => MaybePromise<string | null>,
): Promise<void> {
  let isWritten = false;

  while (!isWritten) {
    // A storage may answer `undefined` for a missing key
    const current = (await tokenStorage.get(key)) ?? null;
    const next = await change(current);

    if (next === current) {
      return;
    }

    isWritten =
      current === null
        ? await tokenStorage.add(key, next!, expiresInSeconds)
        : await tokenStorage.compareAndSwap(key, current, next);
  }
}

/**
 * How many sessions of a user are listed. All are kept in one value, and it is
 * written on each login, so it can not grow forever.
 */
const MAX_LISTED_SESSIONS = 100;

/** A header can be 16 kB, and a real user agent is about 100 characters. */
const MAX_USER_AGENT_LENGTH = 512;

/** Only a new value gets an expiry, and to remove sessions makes none. */
const REMOVE_EXPIRES = 1;

interface StoredSession {
  id: string;
  /** Session epoch, as `se` in the tokens */
  se?: string;
  /** Token version, as `v` in the tokens */
  v: string;
  startedAt: number;
  refreshedAt: number;
  expiresAt: number;
  ip?: string;
  userAgent?: string;
}

const parseSessions = (stored: string | null | undefined): StoredSession[] =>
  stored ? JSON.parse(stored) : [];

/**
 * The sessions of each user, to list them. It does not say if a session is
 * live: that is the key of the session, the session epoch and the token version.
 */
export function createSessionIndex(
  tokenStorage: TokenStorage,
  getSessionEpoch: (userId: unknown) => Promise<string | null>,
) {
  const getKey = (userId: unknown) => `sessions:${userId}`;

  /** Returns the sessions that are listed after the change. */
  const update = async (
    userId: unknown,
    expiresInSeconds: number,
    change: (sessions: StoredSession[]) => MaybePromise<StoredSession[]>,
  ) => {
    let sessions: StoredSession[] = [];
    await updateStored(
      tokenStorage,
      getKey(userId),
      expiresInSeconds,
      async (current) => {
        const now = Date.now();
        sessions = (await change(parseSessions(current)))
          .filter(({ expiresAt }) => expiresAt > now)
          .slice(0, MAX_LISTED_SESSIONS);
        return sessions.length === 0 ? null : JSON.stringify(sessions);
      },
    );
    return sessions;
  };

  /** Like `update`, for a session that now expires in `expiresInSeconds`. */
  const updateAndExtend = async (
    userId: unknown,
    expiresInSeconds: number,
    change: (sessions: StoredSession[]) => StoredSession[],
  ) => {
    const sessions = await update(userId, expiresInSeconds, change);
    // Others can expire later, when `AUTH_TOKEN_EXPIRES` was longer before
    const secondsLeft = sessions.map(({ expiresAt }) =>
      Math.ceil((expiresAt - Date.now()) / 1000),
    );
    await tokenStorage.touch(
      getKey(userId),
      Math.max(expiresInSeconds, ...secondsLeft),
    );
  };

  return {
    async add(
      userId: unknown,
      session: Pick<StoredSession, 'id' | 'se' | 'v' | 'ip' | 'userAgent'>,
      expiresInSeconds: number,
    ) {
      const now = Date.now();
      const added: StoredSession = {
        ...session,
        ip: session.ip || undefined,
        userAgent:
          session.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) || undefined,
        startedAt: now,
        refreshedAt: now,
        expiresAt: now + expiresInSeconds * 1000,
      };
      await updateAndExtend(userId, expiresInSeconds, (sessions) => [
        added,
        ...sessions,
      ]);
    },

    /** Does not add a session that is not listed. */
    async refresh(
      userId: unknown,
      sessionId: string,
      expiresInSeconds: number,
    ) {
      const refreshedAt = Date.now();
      const expiresAt = refreshedAt + expiresInSeconds * 1000;
      await updateAndExtend(userId, expiresInSeconds, (sessions) =>
        sessions.map((session) =>
          session.id === sessionId
            ? { ...session, refreshedAt, expiresAt }
            : session,
        ),
      );
    },

    async remove(userId: unknown, sessionId: string) {
      await update(userId, REMOVE_EXPIRES, (sessions) =>
        sessions.filter(({ id }) => id !== sessionId),
      );
    },

    /** Remove the sessions that are not live in the epoch of the user. */
    async removeEnded(userId: unknown) {
      await update(userId, REMOVE_EXPIRES, async (sessions) => {
        // Read after the sessions. A session can be started in a new epoch
        // while this runs, and with an older epoch it looks like it has ended.
        const epoch = await getSessionEpoch(userId);
        return sessions.filter(({ id, se }) => isInSessionEpoch(id, se, epoch));
      });
    },

    /** The live sessions, the last started first. */
    async list(userId: unknown, tokenVersion: string): Promise<AuthSession[]> {
      const stored = parseSessions(await tokenStorage.get(getKey(userId)));
      const epoch = await getSessionEpoch(userId);
      const isLive = await Promise.all(
        stored.map(
          async ({ id, se, v }) =>
            v === tokenVersion &&
            isInSessionEpoch(id, se, epoch) &&
            Boolean(await tokenStorage.get(id)),
        ),
      );
      return stored
        .filter((_, i) => isLive[i])
        .map(({ id, startedAt, refreshedAt, ip, userAgent }) => ({
          id,
          startedAt: new Date(startedAt),
          refreshedAt: new Date(refreshedAt),
          ip,
          userAgent,
        }));
    },
  };
}
