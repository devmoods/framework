import { DoesNotExistError, Conflict, hashPassword } from '../../dist/index.js';

export interface User {
  id: number;
  name: string | null | undefined;
  password: string;
  email: string;
  verifiedAt: Date | null | undefined;
}

/**
 * Basic in-memory database operations for demo purposes.
 */

const USERS = new Map<string, User>();
let userId = 1;

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(user: AtLeast<User, 'email' | 'password'>) {
  if (USERS.has(user.email!)) {
    throw Conflict('User already exists');
  }

  USERS.set(user.email!, {
    id: userId++,
    name: user.name,
    email: user.email,
    password: await hashPassword(user.password),
    verifiedAt: null,
  });
}

export async function markUserEmailAsVerified(email: string) {
  const user = USERS.get(email);
  if (!user) {
    throw new Error('User does not exist');
  }
  user.verifiedAt = new Date();
}

export async function getUser(email: string): Promise<User> {
  const user = USERS.get(email);

  if (!user) {
    throw new DoesNotExistError(`User with email ${email} does not exist`);
  }

  return user;
}
