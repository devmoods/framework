# Config

Config comes from environment variables. Put them in `.env` for development,
and in `.env.test` for tests.

Install `@devmoods/config` in your app:

```sh
pnpm add @devmoods/config
```

`@devmoods/express-extras`, `@devmoods/postgres` and `@devmoods/sentry` have
it as a peer dependency. They read the config that your app loads, so there
must be one copy only. Use a version all of them accept. `npm ls
@devmoods/config` shows the copies.

Define the config of your app with `@devmoods/config`, and load it before
anything else runs. Start with the config of the library:

```typescript
// src/config.ts
import 'dotenv/config';
import { define, t, loadConfig } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  ...config,
  STRIPE_SECRET_KEY: t.string(),
});

loadConfig(appConfig);
```

The examples load it with `node --import ./src/config.ts` (see `bin/server`),
and the tests with `DOTENV_CONFIG_PATH=.env.test vitest`. Then read it with
`config.STRIPE_SECRET_KEY`, typed.

Use `bin/server manage show-config` to see the config.

## Parsers

`t.string()`, `t.number()`, `t.boolean()` and `t.enum()` take a default value.

- `t.number()` gives the default for an empty value, and throws when the value
  is not a number.
- `t.boolean()` takes `1`, `true`, `yes`, `y`, `on` and `0`, `false`, `no`,
  `n`, `off`.

`readEnv.number()` from `@devmoods/express-extras` gives the default for an
empty value, and throws when the value is not a finite number.

## Errors

Reading `config` before `loadConfig()` throws
`@devmoods/config: access before init`. When `loadConfig()` was called on
another copy of `@devmoods/config`, the error says so. Install one copy (see
above).

`loadConfig()` checks every variable before it throws. When more than one is
invalid, it throws an `AggregateError` that lists all of them, one per line
(`Config KEY (ENV_NAME): message`).

`loadConfig()` does not add the raw value itself, but the message comes from
the parser. The built-in `t.number`, `t.boolean` and `t.enum` include the bad
value, so do not do that in your own parsers for secrets.
