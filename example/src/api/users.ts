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

const userInput = type({
  email: 'string>=3',
  password: 'string>=8',
  name: 'string>=3',
});

export const userRateLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  max: 2,
  windowSizeInSeconds: 3600,
});

router.post(
  '/',
  { request: userInput },
  userRateLimit,
  withTransaction(postgres),
  async (req) => {
    const { email, password, name } = req.body;
    const user = await createUser({
      email,
      password,
      name: name ?? '',
    });

    await sendEmailVerification(user);

    logger.info('user created', { email });

    return [201, filterUser(user)];
  },
);

export type User = Awaited<ReturnType<typeof _findUserByAttribute>>;

export type FilteredUser = ReturnType<typeof filterUser>;

export function filterUser(user: User) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    isEmailVerified: user.isEmailVerified,
    isSuperuser: user.isSuperuser,
    subscriptionPlan: user.subscriptionPlan,
  };
}

async function _findUserByAttribute(
  attribute: 'id' | 'email' | 'stripe_customer_id' | 'google_id',
  value: string,
) {
  const user = await postgres.first<
    Pick<
      DB['users'],
      | 'id'
      | 'email'
      | 'name'
      | 'password'
      | 'email_verified_at'
      | 'is_superuser'
      | 'stripe_customer_id'
      | 'stripe_subscription'
      | 'google_id'
    >
  >(sql`
    SELECT
      users.id::text,
      users.email,
      users.name,
      users.password,
      users.email_verified_at,
      users.is_superuser,
      users.stripe_customer_id,
      users.stripe_subscription,
      users.google_id
    FROM users
    WHERE ${sql.identifier(attribute)} = ${value}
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
    stripeSubscription: user.stripe_subscription,
    googleId: user.google_id,
    subscriptionPlan:
      Object.keys(user.stripe_subscription ?? {}).length > 0 ? 'premium' : null,
  };
}

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(input: AtLeast<User, 'email' | 'password'>) {
  const user = await postgres.transaction(async () => {
    try {
      const { id } = await postgres.get<Pick<DB['users'], 'id'>>(sql`
        INSERT INTO users ${sql.spreadInsert({
          name: input.name || '',
          email: input.email || '',
          password: input.password ? await hashPassword(input.password) : '',
          email_verified_at: null,
          google_id: input.googleId || null,
        })}
        RETURNING id
      `)!;

      return getUserById(id);
    } catch (error: any) {
      if (error instanceof IntegrityError) {
        throw Conflict('User with this email or phone number already exists');
      }
      throw error;
    }
  });

  return user;
}

export function getUserById(id: string) {
  return _findUserByAttribute('id', id);
}

export function getUserByEmail(email: string) {
  return _findUserByAttribute('email', email);
}

export async function getUserAndPasswordByEmail(email: string) {
  const user = await getUserByEmail(email);
  return [user, (user.password ?? '').trim()] as const;
}

/**
 * Mark a user's email as verified.
 */
export async function markUserEmailAsVerified(userId: string) {
  const now = new Date();
  await postgres.query(sql`
    UPDATE users SET email_verified_at = ${now}, updated_at = ${now} 
    WHERE id = ${userId} AND email_verified_at IS NULL
  `);
}

/**
 * Update a user's password.
 */
export async function updateUser(
  userId: string,
  data: Partial<Pick<DB['users'], 'password' | 'google_id' | 'name'>>,
): Promise<void> {
  const result = await postgres.query(sql`
    UPDATE users
    SET ${sql.spreadUpdate({
      ...data,
      updated_at: new Date(),
    })}
    WHERE id = ${userId}
  `);

  if (result.rowCount === 0) {
    throw new Error('Failed to update password');
  }
}

export async function setLastLoginAt(
  userId: string | number,
  metadata: { ip: string; userAgent: string },
) {
  const now = new Date();
  await postgres.query(sql`
    UPDATE users
    SET ${sql.spreadUpdate({
      last_login_at: now,
      last_login_ip: metadata.ip,
      last_login_user_agent: metadata.userAgent,
      updated_at: now,
    })}
    WHERE id = ${userId}
  `);
}

interface SubscriptionData {
  planKey: string;
  provider: 'stripe';
  providerSubscriptionId: string;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  metadata: Record<string, string>;
}

export async function updateStripeCustomer(
  userId: string | number,
  stripeCustomerId: string,
  subscriptionData: SubscriptionData | null,
): Promise<void> {
  const result = await postgres.query(sql`
    UPDATE users
    SET ${sql.spreadUpdate({
      stripe_customer_id: stripeCustomerId,
      stripe_subscription: subscriptionData,
      updated_at: new Date(),
    })}
    WHERE id = ${userId}
  `);

  if (result.rowCount === 0) {
    throw new Error('Failed to update subscription data');
  }
}

export function getUserByStripeCustomerId(stripeCustomerId: string) {
  return _findUserByAttribute('stripe_customer_id', stripeCustomerId);
}

export async function getOrCreateUserByGoogleId(
  googleId: string,
  profile: { fullName: string; email: string },
) {
  try {
    const user = await _findUserByAttribute('google_id', googleId);
    await updateUser(user.id, {
      google_id: googleId,
      name: profile.fullName,
    });
    return user;
  } catch (error) {
    if (!(error instanceof DoesNotExistError)) {
      throw error;
    }
    return createUser({
      email: profile.email,
      password: '',
      googleId: googleId,
      name: profile.fullName,
      isEmailVerified: true,
    });
  }
}
