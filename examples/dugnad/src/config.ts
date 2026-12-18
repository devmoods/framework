import { define, loadConfig, loadEnvFiles } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({ ...config });

loadEnvFiles();
loadConfig(appConfig);
