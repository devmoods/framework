import 'dotenv/config';

import { config } from '@devmoods/express-extras/config';
import {
  define,
  t,
  loadConfig,
  merge,
  withDefault,
} from '@devmoods/typed-config';

declare module '@devmoods/typed-config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  FOO: t.string(),
  IS_EXAMPLE: withDefault(t.boolean(), true),
  STRIPE_SECRET_KEY: t.string(),
  STRIPE_WEBHOOK_SECRET: t.string(),
  GOOGLE_CLIENT_ID: t.string(),
  GOOGLE_CLIENT_SECRET: t.string(),
});

loadConfig(merge(config, appConfig));
