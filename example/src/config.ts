import 'dotenv/config';

import { define, t, loadConfig } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  ...config,
  FOO: t.string(),
  IS_EXAMPLE: t.boolean(true),
  STRIPE_SECRET_KEY: t.string(),
  STRIPE_WEBHOOK_SECRET: t.string(),
});

loadConfig(appConfig);
