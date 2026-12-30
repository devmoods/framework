import { type User } from '../api/users.js';

/** What every fate resolver and source read gets. */
export interface Context {
  /** `null` when nobody is logged in. Then every read finds nothing. */
  user: User | null;
  /** Ends with the live stream or its control POST. */
  liveRequest?: DisposableStack;
}
