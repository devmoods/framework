import {
  Conflict,
  DoesNotExistError,
  hashPassword,
  IntegrityError,
  sql,
  type Connection,
} from '@devmoods/express-extras';

import { postgres } from './setup.js';
import { type DB } from '../types/db.js';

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
  connection: Connection,
  attribute: 'id' | 'email' | 'stripe_customer_id',
  value: string,
) {
  const user = await connection.first<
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
      users.stripe_subscription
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
    subscriptionPlan:
      Object.keys(user.stripe_subscription ?? {}).length > 0 ? 'premium' : null,
  };
}

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(input: AtLeast<User, 'email' | 'password'>) {
  const user = await postgres.transaction(async (tx) => {
    try {
      const { id } = await tx.get<Pick<DB['users'], 'id'>>(sql`
        INSERT INTO users ${sql.spreadInsert({
          name: input.name || '',
          email: input.email || '',
          password: input.password ? await hashPassword(input.password) : null,
          email_verified_at: null,
        })}
        RETURNING id
      `)!;

      return getUserById(tx, id);
    } catch (error: any) {
      if (error instanceof IntegrityError) {
        throw Conflict('User with this email or phone number already exists');
      }
      throw error;
    }
  });

  return user;
}

export function getUserById(connection: Connection, id: string) {
  return _findUserByAttribute(connection, 'id', id);
}

export function getUserByEmail(connection: Connection, email: string) {
  return _findUserByAttribute(connection, 'email', email);
}

export async function getUserAndPasswordByEmail(
  connection: Connection,
  email: string,
) {
  const user = await getUserByEmail(connection, email);
  return [user, (user.password ?? '').trim()] as const;
}

/**
 * Mark a user's email as verified.
 */
export async function markUserEmailAsVerified(
  connection: Connection,
  userId: string,
) {
  const now = new Date();
  await connection.query(sql`
    UPDATE users SET email_verified_at = ${now}, updated_at = ${now} 
    WHERE id = ${userId} AND email_verified_at IS NULL
  `);
}

/**
 * Update a user's password.
 */
export async function updatePassword(
  connection: Connection,
  userId: string,
  password: string,
): Promise<void> {
  const result = await connection.query(sql`
    UPDATE users
    SET password = ${password}, updated_at = ${new Date()}
    WHERE id = ${userId}
  `);

  if (result.rowCount === 0) {
    throw new Error('Failed to update password');
  }
}

export async function setLastLoginAt(
  connection: Connection,
  userId: string,
  metadata: { ip: string; userAgent: string },
) {
  const now = new Date();
  await connection.query(sql`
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
  connection: Connection,
  userId: string,
  stripeCustomerId: string,
  subscriptionData: SubscriptionData | null,
): Promise<void> {
  const result = await connection.query(sql`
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

export function getUserByStripeCustomerId(
  connection: Connection,
  stripeCustomerId: string,
) {
  return _findUserByAttribute(
    connection,
    'stripe_customer_id',
    stripeCustomerId,
  );
}
