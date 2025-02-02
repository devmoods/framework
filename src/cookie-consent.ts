import { Router } from 'express';

import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { validateBody } from './validate.js';

const logger = getLogger();

export function cookieConsent({
  onConsent,
}: {
  onConsent: (consents: string[]) => Promise<void> | void;
}) {
  const router = Router();

  router.get(
    '/',
    route(() => {
      return {
        consents: [],
      };
    }),
  );

  router.post(
    '/',
    validateBody({
      type: 'object',
      properties: {
        consents: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    }),
    route<{ consents: string[] }>(async (req, res) => {
      const { consents } = req.body;
      res.cookie('cookie_consent', consents.join(',') || '1', {
        expires: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        sameSite: 'strict',
        secure: process.env.NODE_ENV === 'production',
      });
      await onConsent?.(consents);
      logger.info('cookie consent');
      return { consents };
    }),
  );

  return router;
}
