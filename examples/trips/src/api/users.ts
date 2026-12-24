import { DoesNotExistError, sql } from '@devmoods/express-extras';
import { type } from 'arktype';

import { postgres } from './setup.js';

export const user = type({ id: 'string', name: 'string', email: 'string' });

export type User = typeof user.infer;

const columns = sql`id, name, email`;

export async function getUserById(id: string) {
  const found = await postgres.first<User>(
    sql`SELECT ${columns} FROM users WHERE id = ${id}`,
  );
  if (!found) {
    throw new DoesNotExistError(`User ${id} not found`);
  }
  return found;
}

const validEmail = type('string.trim').to('string.email');

/** The email as it is saved, or `null` when it is not one. */
export function parseEmail(input: string) {
  const email = validEmail(input.toLowerCase());
  return email instanceof type.errors ? null : email;
}

export async function getUserByEmail(email: string) {
  return postgres.first<User>(
    sql`SELECT ${columns} FROM users WHERE email = ${email}`,
  );
}

/**
 * There is no sign up: the first login makes the account. Only who can read
 * the email gets in.
 */
export async function getOrCreateUserByEmail(input: string) {
  const email = parseEmail(input);
  if (!email) {
    return null;
  }
  return postgres.get<User>(sql`
    INSERT INTO users ${sql.spreadInsert({
      email,
      name: email.split('@')[0],
    })}
    -- Changes nothing, but makes it return the row that is there
    ON CONFLICT (email) DO UPDATE SET email = excluded.email
    RETURNING ${columns}
  `);
}

export async function setLastLoginAt(userId: string) {
  await postgres.query(
    sql`UPDATE users SET last_login_at = now() WHERE id = ${userId}`,
  );
}

export async function updateUserEmail(userId: string, email: string) {
  await postgres.query(sql`
    UPDATE users
    SET email = ${email}, updated_at = now()
    WHERE id = ${userId}
  `);
}

export async function updateUserName(userId: string, name: string) {
  return postgres.get<User>(sql`
    UPDATE users
    SET name = ${name}, updated_at = now()
    WHERE id = ${userId}
    RETURNING ${columns}
  `);
}
