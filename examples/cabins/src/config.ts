import { define, t, loadConfig, loadEnvFiles } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';
import { sentryConfig } from '@devmoods/sentry';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  ...config,
  ...sentryConfig,
  STRIPE_SECRET_KEY: t.string(),
  STRIPE_WEBHOOK_SECRET: t.string(),
});

loadEnvFiles();
loadConfig(appConfig);
