import { type IncomingMessage } from 'node:http';

// Not exported from the package: marking a request as a subrequest makes
// auth skip the token check, so only `createAppFetch()` may do it.

/** The context of the request a request in the same process is made for. */
export const parentStores = new WeakMap<IncomingMessage, Map<string, any>>();

/** The request of each context. */
export const storeRequests = new WeakMap<
  Map<string, any>,
  IncomingMessage & { ip?: string }
>();

/** Mark `req` as made in this process for the request with `parentStore`. */
export function markSubrequest(
  req: IncomingMessage,
  parentStore: Map<string, any>,
) {
  parentStores.set(req, parentStore);
}

export function getRequestOf(store: Map<string, any>) {
  return storeRequests.get(store);
}
