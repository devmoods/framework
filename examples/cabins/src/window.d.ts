import { type FilteredUser } from './api/users.js';

declare global {
  interface Window {
    /** Rendered by the server, see `getInitialData`. */
    readonly store: {
      user?: FilteredUser;
    };
  }
}
