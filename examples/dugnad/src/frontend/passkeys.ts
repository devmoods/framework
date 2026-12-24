import {
  createPasskey,
  getPasskey,
  supportsPasskeys,
} from '@devmoods/express-extras/client';

import { api, getErrorMessage } from './api.js';

export { supportsPasskeys };

export async function addPasskey() {
  const options = await api<Parameters<typeof createPasskey>[0]>(
    'POST',
    '/auth/passkey/register-options',
  );
  await api('POST', '/auth/passkey/register', await createPasskey(options));
}

export async function logInWithPasskey() {
  const options = await api<Parameters<typeof getPasskey>[0]>(
    'POST',
    '/auth/passkey/login-options',
  );
  await api('POST', '/auth/passkey/login', await getPasskey(options));
}

/** The errors of the browser are `DOMException`s, the rest come from `api()`. */
export function getPasskeyErrorMessage(error: unknown) {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
        return 'No passkey was used. Try again, or use your email.';
      case 'InvalidStateError':
        return 'This device has a passkey for you already.';
      case 'ConstraintError':
        return 'This device needs a PIN, a fingerprint or a face to save a passkey.';
      default:
        return 'The browser could not use a passkey.';
    }
  }
  return getErrorMessage(error);
}
