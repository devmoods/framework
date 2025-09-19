import { type createPostgres } from '@devmoods/postgres';
import { type RequestHandler } from 'express';

export function withTransaction(
  postgres: ReturnType<typeof createPostgres>,
): RequestHandler {
  return async function withTransactionMiddleware(req, res, next) {
    try {
      await postgres.transaction(async () => {
        await new Promise((resolve, reject) => {
          res.on('finish', resolve);
          res.on('error', reject);
          next();
        });
      });
    } catch (error) {
      next(error);
    }
  };
}
