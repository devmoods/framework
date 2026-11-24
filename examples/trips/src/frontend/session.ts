import { createStore, useStore } from './store.js';

import { type User } from '../api/users.js';

/**
 * Who uses this device. It is kept, so the app opens offline, and also when
 * the login has expired: the trips are on the device anyway.
 */
export const session = createStore<User | null>('sekk:user', null);

/** Whether the server wants the user to log in again. */
export const expired = createStore<boolean>('sekk:expired', false);

export function useUser() {
  return useStore(session);
}

export function useIsExpired() {
  return useStore(expired);
}
