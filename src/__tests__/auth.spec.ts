import { expect, test } from 'vitest';

import {
  checkIfPasswordsMatch,
  createAuthToken,
  decodeAuthToken,
  hashPassword,
} from '../auth.js';

test('createAuthToken', async () => {
  const first = createAuthToken({});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const second = createAuthToken({});

  expect(first).not.toEqual(second);
});

test('decodeAuthToken', () => {
  const token = createAuthToken({ foo: 'bar' });
  expect(decodeAuthToken(token)).toEqual({
    exp: expect.any(Number),
    foo: 'bar',
    iat: expect.any(Number),
  });
});

test('decodeAuthToken: wrong secret', () => {
  const token = createAuthToken({ foo: 'bar' }, 'f00');
  expect(() => decodeAuthToken(token, 'b4r')).toThrow(
    'Failed to decode auth token: invalid signature',
  );
});

test('checkIfPasswordsMatch', async () => {
  const realPassword = await hashPassword('123456');
  await expect(checkIfPasswordsMatch(realPassword, '12345')).rejects.toThrow(
    'Passwords do not match',
  );

  await expect(checkIfPasswordsMatch('', '12345')).rejects.toThrow(
    'User has no defined password',
  );

  await expect(checkIfPasswordsMatch(realPassword, '123456')).resolves.toEqual(
    true,
  );
});
