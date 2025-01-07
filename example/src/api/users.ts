import { randomUUID } from 'node:crypto';

import {
  Conflict,
  DoesNotExistError,
  hashPassword,
  IntegrityError,
  sql,
  type Connection,
} from '@devmoods/express-extras';

import { postgres } from './setup.js';

export type User = Awaited<ReturnType<typeof _findUserByAttribute>>;

interface FilteredUser extends Omit<User, 'password'> {}

export function filterUser(user: User): FilteredUser {
  const { password, ...rest } = user;
  return rest;
}

async function _findUserByAttribute(
  connection: Connection,
  attribute: 'gid' | 'email',
  value: string,
) {
  const user = await connection.first<{
    gid: string;
    id: string;
    email: string;
    name: string;
    password: string;
    email_verified_at: Date | null;
    is_superuser: boolean;
  }>(sql`
    SELECT
      users.id::text,
      users.gid::text,
      users.email,
      users.name,
      users.password,
      users.email_verified_at,
      users.is_superuser
    FROM users
    WHERE ${sql.identifier(attribute)} = ${value}
  `);

  if (!user) {
    throw new DoesNotExistError(`User with ${attribute} ${value} not found.`);
  }

  return {
    gid: user.gid,
    id: user.id,
    name: user.name,
    email: user.email,
    password: user.password,
    isEmailVerified: user.email_verified_at != null,
    isSuperUser: user.is_superuser,
  };
}

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(input: AtLeast<User, 'email' | 'password'>) {
  const user = await postgres.transaction(async (tx) => {
    try {
      const { gid } = await tx.get<{ gid: string }>(sql`
        INSERT INTO users ${sql.spreadInsert({
          gid: randomUUID(),
          name: input.name || '',
          email: input.email || '',
          password: input.password ? await hashPassword(input.password) : null,
          email_verified_at: null,
        })}
        RETURNING gid
      `)!;

      return getUserById(tx, gid);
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
  return _findUserByAttribute(connection, 'gid', id);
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
