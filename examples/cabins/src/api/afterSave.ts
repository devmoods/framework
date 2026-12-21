import { getLogger, withDeadline } from '@devmoods/express-extras';

const logger = getLogger();

/** See `withDeadline`: Redis can wait for good, and does not fail. */
const TIMEOUT_MS = 3000;

/**
 * For what comes after the data is saved: emails, messages, live updates. If
 * Redis or Faktory is down, the user should still hear that it was saved, and
 * soon. An error would only make them try again, and then the cabin is taken.
 *
 * Call it when no transaction is open, after `postgres.transaction()` has
 * returned. `postgres.onCommit()` also runs after the commit, but it has no
 * time limit, and a hook that fails makes `postgres.transaction()` throw a
 * `CommitHookError`, so the request fails. Inside a transaction (also in
 * `withTransaction()`), use `postgres.onCommit(() => afterSave(...))`.
 */
export async function afterSave(...tasks: (() => Promise<unknown>)[]) {
  const results = await Promise.allSettled(
    tasks.map((task) => withDeadline(task, TIMEOUT_MS)),
  );

  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error(result.reason as Error);
    }
  }
}
