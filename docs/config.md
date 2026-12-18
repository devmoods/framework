# Config

Config comes from environment variables. Put them in `.env` for development,
and in `.env.test` for tests.

Install `@devmoods/config` in your app:

```sh
pnpm add @devmoods/config
```

`@devmoods/express-extras`, `@devmoods/postgres` and `@devmoods/sentry` have
it as a peer dependency. They read the config that your app loads. The
copies of `@devmoods/config` in a process share it (it is kept on
`globalThis`), but install one copy only: the types you add with
`declare module '@devmoods/config'` belong to one copy, and a copy of 0.5.0
or older has its own config. Use a version all of them accept. `npm ls
@devmoods/config` shows the copies.

Node reads env files itself, so you do not need `dotenv`. `loadEnvFiles()`
puts the variables from the env file in the current folder in `process.env`.
Under Vitest (`VITEST` is set) it reads `.env.test`, and throws when it is
missing. Else it reads `.env` when it is there: in production the variables
come from the environment. Like `dotenv`, it does not change variables that
are set already, and does not expand `${VAR}`.

Define the config of your app with `@devmoods/config`, and load it before
anything else runs. Start with the config of the library:

```typescript
// src/config.ts
import { define, t, loadConfig, loadEnvFiles } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}

const appConfig = define({
  ...config,
  STRIPE_SECRET_KEY: t.string(),
});

loadEnvFiles();
loadConfig(appConfig);
```

The examples load it with `node --import ./src/config.ts` (see `bin/server`,
which runs from the app folder, so the env file is found from any folder),
and the tests import it in `src/setupTests.ts` and `src/setupTests.global.ts`.
Vitest sets `VITEST`, so the tests read `.env.test`. Vite does not put `.env`
in `process.env`, so a `vite.config.ts` that reads it (like `PORT` for the
proxy) calls `loadEnvFiles()` too. Then read it with
`config.STRIPE_SECRET_KEY`, typed.

Use `bin/server manage show-config` to see the config. It hides secret values;
`--reveal` shows them (see [Management commands](management-commands.md)).

## Parsers

`t.string()`, `t.number()`, `t.boolean()` and `t.enum()` take a default value.
Without one, a missing value gives:

| Parser        | Without a default | Type                      |
| ------------- | ----------------- | ------------------------- |
| `t.string()`  | `''`              | `string`                  |
| `t.number()`  | `undefined`       | `number \| undefined`     |
| `t.boolean()` | `false`           | `boolean`                 |
| `t.enum()`    | `undefined`       | `'a' \| 'b' \| undefined` |

- `t.number()` gives the default for an empty value, and throws when the value
  is not a number.
- `t.boolean()` takes `1`, `true`, `yes`, `y`, `on` and `0`, `false`, `no`,
  `n`, `off`.
- `t.enum()` gives the default for an empty value, and throws when the value
  is not one of the values.

`readEnv.number()` from `@devmoods/express-extras` gives the default for an
empty value, and throws when the value is not a finite number.

## Required variables

`t.required()` makes `loadConfig()` throw when a variable is missing or
blank (only spaces). The default of the parser does not count. The type has
no `undefined`:

```typescript
const appConfig = define({
  STRIPE_SECRET_KEY: t.required(t.string()), // string, not ''
  WORKERS: t.required(t.number()), // number
  REGION: t.required(t.enum(['eu', 'us'])), // 'eu' | 'us'
});
```

`when` requires it only when it gives `true`. It gets the variables that
`loadConfig()` reads. Else the parser gives its default, so the type does not
change:

```typescript
const appConfig = define({
  // '' in development and tests, required in production
  STRIPE_SECRET_KEY: t.required(t.string(), {
    when: (env) => env.NODE_ENV === 'production',
  }),
});
```

The libraries do not require their variables, since an app may not use the
feature. `auth.assertConfig()` and `assertCsrfConfig()` check them at start
(see [Auth](auth.md)).

## Override values

`overrideConfig()` changes values until you call the function it gives, like
in a test. It throws before `loadConfig()`. You can call the functions in any
order, and twice. `loadConfig()` and `resetConfig()` drop the overrides.

## Errors

Reading `config` before `loadConfig()` throws
`@devmoods/config: access before init`. When `loadConfig()` was called on a
copy of 0.5.0 or older, the error says so. Install one copy (see above).

The packages do not read `config` when they are imported, only when they are
used. Tools that import server code without the config, like Vite plugins and
code generators, do not need `loadConfig()` first.

`loadConfig()` checks every variable before it throws. When more than one is
invalid or missing, it throws an `AggregateError` that lists all of them, one
per line (`Config KEY (ENV_NAME): message`). A missing required variable
gives `Required value is missing`.

`loadConfig()` does not add the raw value itself, but the message comes from
the parser. The built-in `t.number`, `t.boolean` and `t.enum` include the bad
value, so do not do that in your own parsers for secrets.
