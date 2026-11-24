import { getLogger } from '@devmoods/express-extras';

const logger = getLogger();

/**
 * For what comes after the data is saved: emails, messages, live updates. If
 * Redis or Faktory is down, the user should still hear that it was saved. An
 * error would only make them try again, and then the cabin is taken.
 */
export async function afterSave(...tasks: (() => Promise<unknown>)[]) {
  const results = await Promise.allSettled(
    tasks.map(async (task) => {
      await task();
    }),
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error(result.reason as Error);
    }
  }
}
