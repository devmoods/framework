import { define, loadConfig } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';
import { extendMatchers } from '@devmoods/express-extras/vitest';

import './__tests__/traceCollector.ts';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

extendMatchers(expect);

const appConfig = define({
  ...config,
});

loadConfig(appConfig);
