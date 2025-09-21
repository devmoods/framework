import { define, t } from '@devmoods/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof postgresConfig> {}
}

export const postgresConfig = define({
  POSTGRES_URL: t.string(),
  POSTGRES_PRINT_SQL: t.boolean(false),
});
