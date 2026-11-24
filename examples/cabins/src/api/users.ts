import {
  Conflict,
  createRouter,
  DoesNotExistError,
  getLogger,
  hashPassword,
  IntegrityError,
  rateLimit,
  sql,
  withTransaction,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { sendEmailVerification } from './auth.js';
import { postgres, redis } from './setup.js';

import { type DB } from '../types/db.gen.js';

const logger = getLogger();

export const router = createRouter();

const filteredUser = type({
  id: 'string',
  name: 'string',
  email: 'string',
  isEmailVerified: 'boolean',
  isSuperuser: 'boolean',
  isMember: 'boolean',
});

export const userRateLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'user-registration',
  max: 10,
  windowSizeInSeconds: 3600,
});

router.post(
  '/',
  {
    request: type({
      email: type('string.trim').to('string.email'),
      password: '8 <= string <= 200',
      name: '2 <= string <= 100',
    }),
    response: filteredUser,
    successStatus: 201,
  },
  userRateLimit,
  withTransaction(postgres),
  async (req) => {
    const { email, password, name } = req.body;
    const user = await createUser({ email, password, name });

    await sendEmailVerification(user);

    logger.info('user created', { userId: user.id });

    return [201, filterUser(user)];
  },
);

export type User = Awaited<ReturnType<typeof findUserByAttribute>>;

export type FilteredUser = typeof filteredUser.infer;

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

/** What the user may know about themselves. */
export function filterUser(user: User): FilteredUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    isEmailVerified: user.isEmailVerified,
    isSuperuser: user.isSuperuser,
    isMember: user.isMember,
  };
}

const ACTIVE_STATUSES = ['active', 'trialing', 'past_due'];

async function findUserByAttribute(
  attribute: 'id' | 'email' | 'stripe_customer_id' | 'google_id',
  value: string,
) {
  const user = await postgres.first<DB['users']>(sql`
    SELECT *
    FROM users
    WHERE ${sql.identifier(attribute)} = ${
      attribute === 'email' ? normalizeEmail(value) : value
    }
  `);

  if (!user) {
    throw new DoesNotExistError(`User with ${attribute} ${value} not found.`);
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    password: user.password,
    isEmailVerified: user.email_verified_at != null,
    isSuperuser: user.is_superuser,
    stripeCustomerId: user.stripe_customer_id,
    googleId: user.google_id,
    isMember: ACTIVE_STATUSES.includes(user.stripe_subscription?.status),
  };
}

export function getUserById(id: string) {
  return findUserByAttribute('id', id);
}

export function getUserByEmail(email: string) {
  return findUserByAttribute('email', email);
}

export function getUserByStripeCustomerId(stripeCustomerId: string) {
  return findUserByAttribute('stripe_customer_id', stripeCustomerId);
}

export async function getUserAndPasswordByEmail(email: string) {
  const user = await getUserByEmail(email);
  return [user, user.password] as const;
}

interface CreateUserInput {
  name: string;
  email: string;
  password: string | null;
  googleId?: string;
  isEmailVerified?: boolean;
}

export async function createUser(input: CreateUserInput) {
  return postgres.transaction(async () => {
    try {
      const { id } = await postgres.get<Pick<DB['users'], 'id'>>(sql`
        INSERT INTO users ${sql.spreadInsert({
          name: input.name,
          email: normalizeEmail(input.email),
          password: input.password ? await hashPassword(input.password) : '',
          email_verified_at: input.isEmailVerified ? new Date() : null,
          google_id: input.googleId,
        })}
        RETURNING id
      `);

      return await getUserById(id);
    } catch (error) {
      if (error instanceof IntegrityError) {
        throw Conflict('A user with this email already exists', {
          cause: error,
        });
      }
      throw error;
    }
  });
}

export async function updateUser(
  userId: string,
  data: Partial<DB['users']>,
): Promise<void> {
  const result = await postgres.query(sql`
    UPDATE users
    SET ${sql.spreadUpdate({ ...data, updated_at: new Date() })}
    WHERE id = ${userId}
  `);

  if (result.rowCount === 0) {
    throw new Error('Failed to update user');
  }
}

export function markUserEmailAsVerified(userId: string) {
  return updateUser(userId, { email_verified_at: new Date() });
}

export function setLastLoginAt(
  userId: string,
  metadata: { ip: string; userAgent: string },
) {
  return updateUser(userId, {
    last_login_at: new Date(),
    last_login_ip: metadata.ip || null,
    last_login_user_agent: metadata.userAgent,
  });
}

const ignoreMissing = (error: unknown) => {
  if (error instanceof DoesNotExistError) {
    return null;
  }
  throw error;
};

export async function getOrCreateUserByGoogleId(
  googleId: string,
  profile: { fullName: string; email: string },
) {
  return postgres.transaction(async () => {
    const known = await findUserByAttribute('google_id', googleId).catch(
      ignoreMissing,
    );
    if (known) {
      return known;
    }

    const sameEmail = await getUserByEmail(profile.email).catch(ignoreMissing);
    if (sameEmail?.isEmailVerified) {
      // Google and the user have both proved that they own the address.
      await updateUser(sameEmail.id, { google_id: googleId });
      return getUserById(sameEmail.id);
    }

    // Conflicts when the address belongs to an unverified account, which
    // anybody could have made to get into the real owner's account later.
    return createUser({
      name: profile.fullName,
      email: profile.email,
      password: null,
      googleId,
      isEmailVerified: true,
    });
  });
}
