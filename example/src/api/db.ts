import {
  DoesNotExistError,
  Conflict,
  hashPassword,
} from '@devmoods/express-extras';

export interface User {
  id: string;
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

USERS.set('admin@example.com', {
  id: `${userId++}`,
  name: 'Test User',
  email: 'admin@example.com',
  password: await hashPassword('password'),
  verifiedAt: new Date(),
});

type AtLeast<T, K extends keyof T> = Partial<T> & Pick<T, K>;

export async function createUser(input: AtLeast<User, 'email' | 'password'>) {
  if (USERS.has(input.email!)) {
    throw Conflict('User already exists');
  }

  const user = {
    id: `${userId++}`,
    name: input.name,
    email: input.email,
    password: await hashPassword(input.password),
    verifiedAt: null,
  };

  USERS.set(user.email!, user);
  return user;
}

export async function markUserEmailAsVerified(email: string) {
  const user = USERS.get(email);
  if (!user) {
    throw new Error('User does not exist');
  }
  user.verifiedAt = new Date();
}

export async function getUserByEmail(email: string): Promise<User> {
  const user = USERS.get(email);

  if (!user) {
    throw new DoesNotExistError(`User with email ${email} does not exist`);
  }

  return user;
}

export async function getUserById(id: string): Promise<User> {
  for (const user of USERS.values()) {
    if (user.id === id) {
      return user;
    }
  }
  throw new DoesNotExistError(`User with id ${id} does not exist`);
}
