import { define, t } from '@devmoods/typed-config';

declare module '@devmoods/typed-config' {
  interface Config extends ConfigFromDefs<typeof postgresConfig> {}
}

export const postgresConfig = define({
  POSTGRES_URL: t.string(),
});
