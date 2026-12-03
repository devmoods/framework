import { type FilteredUser } from './api/users.js';

declare global {
  interface Window {
    /** Rendered by the server, see `entry-server.tsx`. */
    readonly store: {
      user?: FilteredUser;
      /** For the `X-CSRF-Token` header. */
      csrfToken: string;
      /** For the analytics script. */
      analyticsDomain: string;
    };
  }
}
