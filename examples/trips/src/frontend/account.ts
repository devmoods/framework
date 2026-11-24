import { HttpError } from '@devmoods/fetch';

import { api, csrfFetch, getStatus } from './api.js';
import { expired, session } from './session.js';
import { sync } from './sync.js';
import { trips } from './trips.js';

import { type User } from '../api/users.js';

/** Removes everything of the user from the device, also what is not sent. */
function clearDevice() {
  sync.clear();
  trips.clear();
  session.clear();
  expired.clear();
}

/** Asks the server who is logged in. */
async function refreshUser() {
  const user = await api<User>('GET', '/auth/me');
  const previous = session.get();
  if (previous && previous.id !== user.id) {
    // What is on the device belongs to somebody else
    clearDevice();
  }
  expired.set(false);
  session.set(user);
}

export async function requestCode(email: string) {
  const { challengeId } = await api<{ challengeId: string }>(
    'POST',
    '/auth/passwordless/request-token',
    { email },
  );
  return challengeId;
}

export async function logInWithCode(challengeId: string, otp: string) {
  await api('POST', '/auth/passwordless/login', {
    type: 'otp',
    challengeId,
    otp,
  });
  await refreshUser();
}

export async function logInWithToken(token: string) {
  await api('POST', '/auth/passwordless/login', { type: 'token', token });
  await refreshUser();
}

/** Sees if the login is still good. Being offline says nothing about that. */
export async function checkSession() {
  if (!session.get() || navigator.onLine === false) {
    return;
  }
  try {
    await refreshUser();
  } catch (error) {
    if (getStatus(error) === 401) {
      expired.set(true);
    }
  }
}

export async function changeName(name: string) {
  session.set(await api<User>('PUT', '/profile', { name }));
}

/** Needs the network: else the cookie would still be good on this device. */
export async function logOut() {
  // It answers with a redirect. No need to follow it.
  const response = await csrfFetch('/api/v1/auth/logout', {
    method: 'POST',
    redirect: 'manual',
  });
  if (!response.ok && response.type !== 'opaqueredirect') {
    throw new HttpError(response);
  }
  clearDevice();
}
