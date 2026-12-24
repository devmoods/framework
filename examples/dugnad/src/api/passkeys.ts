import { config } from '@devmoods/config';
import {
  type Passkey,
  sql,
  type StoredPasskey,
  Unauthorized,
} from '@devmoods/express-extras';

import { sendEmailJob } from './jobs.js';
import { postgres } from './setup.js';
import { type User } from './users.js';

interface UserPasskey {
  id: string;
  transports: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
}

export async function getPasskey(id: string) {
  return postgres.first<StoredPasskey>(sql`
    SELECT id, user_id AS "userId", public_key AS "publicKey", counter
    FROM passkeys
    WHERE id = ${id}
  `);
}

export async function getPasskeys(user: User) {
  return postgres.all<UserPasskey>(sql`
    SELECT
      id,
      transports,
      created_at AS "createdAt",
      last_used_at AS "lastUsedAt"
    FROM passkeys
    WHERE user_id = ${user.id}
    ORDER BY created_at, id
  `);
}

/** The email is a job in the same transaction: both are saved, or none. */
export async function savePasskey(user: User, passkey: Passkey) {
  await postgres.transaction(async () => {
    await postgres.query(sql`
      INSERT INTO passkeys ${sql.spreadInsert({
        id: passkey.id,
        user_id: user.id,
        public_key: passkey.publicKey,
        counter: passkey.counter,
        transports: passkey.transports,
      })}
    `);
    await sendEmailJob.delay({
      to: user.email,
      subject: 'A passkey was added to your Dugnad account',
      message: `
Somebody added a passkey to your account, and can log in with it.

If it was not you, log in and delete it under "My tasks". That also logs out
everybody else from your account:
${config.PUBLIC_URL}/me
`,
    });
  });
}

/**
 * Keeps the highest counter, since two logins can come at once. Throws when
 * the passkey was deleted during the login, so it makes no new session.
 */
export async function setPasskeyUsed({ id }: StoredPasskey, counter: number) {
  const { rowCount } = await postgres.query(sql`
    UPDATE passkeys
    SET counter = greatest(counter, ${counter}), last_used_at = now()
    WHERE id = ${id}
  `);
  if (rowCount === 0) {
    throw Unauthorized('Passkey not found');
  }
}

/** Only a passkey of `user`. Does nothing when it is deleted already. */
export async function deletePasskey(user: User, id: string) {
  await postgres.query(sql`
    DELETE FROM passkeys
    WHERE id = ${id} AND user_id = ${user.id}
  `);
}
