# Management commands

Commands for the command line, like the management commands of Django. Put
them in `src/manage.ts`:

```typescript
import {
  registerDefaultCommands,
  registerManagementCommand,
  resources,
  runManagementCommands,
  withResources,
} from '@devmoods/express-extras';

import { app } from './api/index.js';
import { postgres } from './api/setup.js';

registerDefaultCommands(app);

registerManagementCommand((command, cli) => {
  command('hello').action(() => {
    cli.writeLine('Hello World');
  });
});

// Ends the pools when the commands are done, also when they fail.
await withResources([resources.postgres(postgres)], () =>
  runManagementCommands(),
);
```

```bash
bin/server manage --help
bin/server manage hello
```

## Built-in commands

`registerDefaultCommands(app)` adds:

- `migrate`: database migrations, like `migrate up`. See
  [`@devmoods/postgres`](../packages/@devmoods/postgres/README.md).
- `routes`: the routes of the app. `--openapi` gives the OpenAPI spec, and
  `--json` gives JSON (see [Router](router.md#routes-and-openapi)).
- `password-hash`: hash a password.
- `show-config`: the config. `--json` gives JSON. It shows `[redacted]` for
  secret values: strings in keys with `SECRET`, `PASS`, `TOKEN`, `KEY`,
  `PRIVATE`, `CREDENTIAL`, `WEBHOOK` or `SIGNATURE` in the name (also
  `REDIS_KEY_PREFIX`), and in keys named `AUTH` or that end in `_AUTH`
  (`BASIC_AUTH`, also `basicAuth` in an object, but not
  `AUTH_COOKIE_SAME_SITE` or `oAuth`). In URLs it hides the password (the user
  name when there is no password), query params with such names (also
  `x-auth`), and `sig` (`POSTGRES_URL`, `REDIS_URL`, signed URLs). `--reveal`
  shows them.
- `generate-api`: TypeScript types and a client (SDK) from `openapi.json`,
  in `src/types/api-gen`. `--no-sdk` gives only the types. Needs
  `@hey-api/openapi-ts` (see [Vite and build tools](vite.md)).
- `generate-db`: TypeScript types from the database, in `src/types/db.gen.ts`.
- `jobs-migration`: the SQL for the table of `PostgresJobBackend` (see
  [Jobs](jobs.md#postgresql)).

`registerJobCommands(backend)` adds commands for failed jobs (see
[Jobs](jobs.md#failed-jobs)).

## Resources

`cli.wrap(action, { resources })` starts resources for one command, and stops
them after, also when it fails:

```typescript
registerManagementCommand((command, cli) => {
  // Connects to Redis only for this command, and closes it after.
  command('seed').action(
    cli.wrap(() => seed(), { resources: [resources.redis(redis)] }),
  );
});
```

Commands do not run the `onStart` of the app. See
[Start, health and shutdown](app.md#scripts-and-commands).
