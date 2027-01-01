import { HttpError } from '@devmoods/fetch';

import { api, csrfFetch, getStatus } from './api.js';
import { expired, session } from './session.js';
import { sync } from './sync.js';
import { fetchTrips, syncEverything, trips } from './trips.js';

import { type Trip } from '../api/trips.js';
import { type User } from '../api/users.js';

/** Removes everything of the user from the device, also what is not sent. */
async function clearDevice() {
  const cleared = sync.clear();
  trips.clear();
  session.clear();
  expired.clear();
  await cleared;
}

/** Asks the server who is logged in. */
async function refreshUser() {
  const user = await api<User>('GET', '/auth/me');
  const previous = session.get();
  if (previous && previous.id !== user.id) {
    // What is on the device belongs to somebody else
    await clearDevice();
  }
  expired.set(false);
  session.set(user);
}

async function syncTrips(answer?: Promise<Trip[]>) {
  try {
    await syncEverything(answer);
  } catch (error) {
    if (getStatus(error) === 401) {
      expired.set(true);
    }
    // Otherwise there is no coverage. We try again later.
  }
}

/** Resolves when we know who logged in. The trips come after that. */
async function finishLogin() {
  // With no trips on the device there is nothing to send first, so ask for the
  // list now. Until it is here, the app says that there are no trips.
  const answer = trips.get().length === 0 ? fetchTrips() : undefined;
  // If this fails, `syncTrips()` handles it, or nobody needs the list
  answer?.catch(() => {});

  await refreshUser();
  void syncTrips(answer);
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
  await finishLogin();
}

export async function logInWithToken(token: string) {
  await api('POST', '/auth/passwordless/login', { type: 'token', token });
  await finishLogin();
}

/** Sees if the login is still good. Being offline says nothing about that. */
async function checkSession() {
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

/** Sees if the login is still good, and then syncs the trips. */
export async function catchUp() {
  await checkSession();
  await syncTrips();
}

export async function changeName(name: string) {
  session.set(await api<User>('PUT', '/profile', { name }));
}

/** Sends a code to the address the user has now, and one to the new one. */
export async function requestEmailChange(email: string) {
  const { challengeId } = await api<{ challengeId: string }>(
    'POST',
    '/auth/change-email-request',
    { email },
  );
  return challengeId;
}

/** The other devices of the user must log in again, but not this one. */
export async function changeEmail(
  challengeId: string,
  currentEmailOtp: string,
  newEmailOtp: string,
) {
  await api('POST', '/auth/change-email', {
    challengeId,
    currentEmailOtp,
    newEmailOtp,
  });
  await refreshUser();
}

/** Needs the network: else the cookie would still be good on this device. */
export async function logOut() {
  const response = await csrfFetch('/api/v1/auth/logout', { method: 'POST' });
  if (!response.ok) {
    throw new HttpError(response);
  }
  await clearDevice();
}
