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
  attribute: 'id' | 'email',
  value: string,
) {
  const user = await connection.first<{
    id: string;
    email: string;
    name: string;
    password: string;
    email_verified_at: Date | null;
  }>(sql`
    SELECT
      users.id::text,
      users.email,
      users.name,
      users.password,
      users.email_verified_at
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
  };
}

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(input: AtLeast<User, 'email' | 'password'>) {
  const user = await postgres.transaction(async (tx) => {
    try {
      const { id } = await tx.get<{ id: string }>(
        sql`INSERT INTO users ${sql.spreadInsert({
          name: input.name || '',
          email: input.email || '',
          password: input.password ? await hashPassword(input.password) : null,
          email_verified_at: null,
        })} RETURNING id`,
      )!;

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

export async function markUserEmailAsVerified(email: string) {
  const now = new Date();
  await postgres.transaction((tx) =>
    tx.query(sql`
      UPDATE users ${sql.spreadUpdate({ email_verified_at: now, updated_at: now })}
      WHERE email = ${email} AND email_verified_at IS NULL
    `),
  );
}
