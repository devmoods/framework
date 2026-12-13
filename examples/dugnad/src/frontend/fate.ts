import { createFateClient } from 'react-fate/client';

import { csrfFetch } from './api.js';

/**
 * One client for the app. `csrfFetch` adds the CSRF token that `before()`
 * wants on every POST. The live views use an EventSource, which can not send
 * headers, so they are a GET and go by the session cookie. When the live
 * connection breaks, the views keep what they have and the client connects
 * again by itself.
 */
export function createClient() {
  return createFateClient({
    url: '/api/v1/fate',
    liveUrl: '/api/v1/fate/live',
    fetch: csrfFetch,
  });
}
