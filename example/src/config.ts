import 'dotenv/config';

import { define, t, loadConfig, merge } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  FOO: t.string(),
  IS_EXAMPLE: t.boolean(true),
  STRIPE_SECRET_KEY: t.string(),
  STRIPE_WEBHOOK_SECRET: t.string(),
  GOOGLE_CLIENT_ID: t.string(),
  GOOGLE_CLIENT_SECRET: t.string(),
});

loadConfig(merge(config, appConfig));
