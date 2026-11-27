import { getLogger } from './logger.js';
import { createRouter } from './router.js';
import { jsonSchema } from './validate.js';

const logger = getLogger();

export function cookieConsent({
  onConsent,
}: {
  onConsent: (consents: string[]) => Promise<void> | void;
}) {
  const router = createRouter();

  router.get('/', {}, async (req) => {
    const cookie = req.cookies?.cookie_consent;
    const consents =
      typeof cookie === 'string' && cookie !== '' && cookie !== '1'
        ? cookie.split(',').filter(Boolean)
        : [];
    return {
      consents,
    };
  });

  router.post(
    '/',
    {
      request: jsonSchema<{
        consents: string[];
      }>({
        type: 'object',
        required: ['consents'],
        properties: {
          consents: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      }),
    },
    async (req, res) => {
      const { consents } = req.body;
      await onConsent?.(consents);
      res.cookie('cookie_consent', consents.join(',') || '1', {
        expires: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        sameSite: 'strict',
        secure: process.env.NODE_ENV === 'production',
      });
      logger.info('cookie consent');
      return { consents };
    },
  );

  return router.getRouter();
}
