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

Node reads env files itself, so you do not need `dotenv`. Put the variables
from the file in `process.env` first, in a file of its own. ES modules run
their imports before their own code, so this must be imported before the
config:

```typescript
// src/loadEnv.ts
import { existsSync } from 'node:fs';

if (process.env.VITEST) {
  process.loadEnvFile('.env.test');
} else if (existsSync('.env')) {
  process.loadEnvFile('.env');
}
```

`process.loadEnvFile()` throws when the file is missing, so check for `.env`:
in production the variables come from the environment. Like `dotenv`, it does
not change variables that are set already, and does not expand `${VAR}`.

Define the config of your app with `@devmoods/config`, and load it before
anything else runs. Start with the config of the library:

```typescript
// src/config.ts
import './loadEnv.js';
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
and the tests import it in `src/setupTests.ts` and `src/setupTests.global.ts`.
Vitest sets `VITEST`, so the tests read `.env.test`. Then read it with
`config.STRIPE_SECRET_KEY`, typed.

Use `bin/server manage show-config` to see the config. It hides secret values;
`--reveal` shows them (see [Management commands](management-commands.md)).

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

The packages do not read `config` when they are imported, only when they are
used. Tools that import server code without the config, like Vite plugins and
code generators, do not need `loadConfig()` first.

`loadConfig()` checks every variable before it throws. When more than one is
invalid, it throws an `AggregateError` that lists all of them, one per line
(`Config KEY (ENV_NAME): message`).

`loadConfig()` does not add the raw value itself, but the message comes from
the parser. The built-in `t.number`, `t.boolean` and `t.enum` include the bad
value, so do not do that in your own parsers for secrets.
