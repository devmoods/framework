# AGENTS.md

Tips and tricks for coding agents working in this monorepo.

## Repository shape

- Package manager: `pnpm`
- Workspace file: `pnpm-workspace.yaml`
- Monorepo packages live under `packages/@devmoods/*`
- Runnable example apps live in `examples/`: `cabins` (SSR), `trips` (offline-first, sync-engine) and `dugnad` (fate, live updates, `@devmoods/ui`)
- Main library package: `packages/@devmoods/express-extras`
- Formal models (Quint) live in `specs/`. `specs/postgres-transactions`
  models `postgres.transaction()`: change it with the transaction code in
  `packages/@devmoods/postgres/src/postgres.ts`, and run its `check.sh`.
  `specs/jobs` models `PostgresJobBackend` and `RedisJobBackend`: change it
  with `postgres-jobs.ts` and `redis-jobs.ts` in express-extras.
  `specs/lifecycle` models the shared `LISTEN` and `SUBSCRIBE` sessions in
  `channels.ts` in express-extras, how `start()` and the signal handler in
  `listen.ts` start and stop the resources, `writeChunk()` in `streams.ts`,
  and `createSharedLiveBus()` in fate. `specs/sync-engine` models the sync
  protocol of `@devmoods/sync-engine` (`server.ts` and `client.ts`): change
  it with them. CI does not check the models on push: run the `check.sh`,
  and the Specs workflow (`workflow_dispatch`) for a PR that changes them.
  CI does run `specs/check-traces.sh`. It runs the tests once, and then
  `check.sh traces` in three of the folders.
  `specs/postgres-transactions/check.sh traces` checks each
  `postgres.transaction()` in the tests of postgres, fate, sync-engine,
  postgres-admin and express-extras against the model. A test that mocks
  `query()` must call `tx.trace({ step: 'outOfModel', reason })`.
  `specs/lifecycle/check.sh traces` checks each Postgres and Redis
  event stream backend in the express-extras tests against `pubsub.qnt`,
  and each app (`start()` and the shutdown) against `resources.qnt`. A
  test whose fakes answer out of order calls `outOfModel(backend, reason)`
  from `src/__tests__/pubsubOutOfModel.ts`. And `specs/jobs/check.sh traces`
  checks each `PostgresJobBackend` and `RedisJobBackend` in each
  express-extras test against its model. A test that changes jobs by hand calls
  `jobsOutOfModel(backend, reason)` from `src/__tests__/jobsOutOfModel.ts`
- `specs/smt` has Z3 proofs of `checkRequest()` in `csrf.ts`, the functions in
  `http/trustProxy.ts`, and the Lua scripts in `rate-limit.ts` and
  `auth/tokenStorage.ts`. Change a model with its code. CI runs
  `specs/smt/check.sh typecheck prove conformance`; `conformance` runs the
  built code and Redis against the models
- `docs/verification.md` lists the models, property tests, type tests and
  lint rules, and how to rerun a failing seed

Current workspace packages:

- `packages/@devmoods/config`
- `packages/@devmoods/express-extras`
- `packages/@devmoods/fate`
- `packages/@devmoods/observability`
- `packages/@devmoods/oxc`
- `packages/@devmoods/postgres`
- `packages/@devmoods/postgres-admin`
- `packages/@devmoods/sentry`
- `packages/@devmoods/sync-engine`
- `examples/cabins`
- `examples/trips`
- `examples/dugnad`

## High-signal commands

Run these from the repo root unless noted otherwise:

- Install deps: `pnpm install`
- Build everything: `pnpm run build`
- Lint everything: `pnpm run lint`
- Test everything: `pnpm run test`
  - It builds first, since packages import each other from `dist/`. A
    per-package test needs the packages it uses built.
  - Make sure the test `--coverage` is always 100%. The CI will FAIL if not.
- Format repo: `pnpm run format`
- Start the SSR example in watch mode: `pnpm run start`
- Start its worker: `pnpm run start:worker`
- Start the offline-first example: `pnpm run start:trips`
- Start the fate example: `pnpm run start:dugnad`

Useful per-package patterns:

- Most packages support: `pnpm --dir <path> run lint`
- Most packages support: `pnpm --dir <path> run test --run --coverage`
- Most packages support: `pnpm --dir <path> run build`

Examples:

- `pnpm --dir packages/@devmoods/express-extras run test --run --coverage`
- `pnpm --dir packages/@devmoods/postgres run test --run --coverage``
- `pnpm --dir examples/cabins run manage routes`
- `pnpm --dir examples/trips run manage migrate up`

## Runtime and language conventions

- ESM only. `package.json` files use `"type": "module"`.
- TypeScript uses strict settings.
- Root `tsconfig.json` uses:
  - `module: "NodeNext"`
  - `target: "ES2022"`
  - `strict: true`
  - `verbatimModuleSyntax: true`
  - `rewriteRelativeImportExtensions: true`
- Prefer valid ESM imports with explicit relative paths/extensions when needed.
- Use TypeScript to the full for a good developer experience: precise
  types and inference in public APIs, not `any` or loose casts.
- The repo targets modern Node. CI runs on Node `26.x` only.
- `@devmoods/express-extras`, `@devmoods/postgres`, and related packages declare `node >=26 <27`.

## Testing and services

Some tests need external services.

CI provides:

- PostgreSQL on `localhost:5432`, with `fsync` off
- Redis on `localhost:6379`
- Faktory on `localhost:7419`

Common CI env vars:

- `PGHOST=localhost`
- `PGUSER=postgres`
- `PGPASSWORD=postgres`
- `PGPORT=5432`
- `FAKTORY_URL=tcp://faktory:faktory@localhost:7419`

Databases created in CI:

- `express_extras_cabins` and `express_extras_cabins_test`
- `express_extras_trips` and `express_extras_trips_test`
- `express_extras_dugnad` and `express_extras_dugnad_test`

Practical advice:

- If a test touches Postgres, Redis, jobs, auth, or the example apps, expect environment/setup requirements.
- Tests load `.env.test` with `process.loadEnvFile()`, not `dotenv`: in
  `vitest.config.ts` (or `vite.config.ts`) in the packages, and with
  `loadEnvFiles()` from `@devmoods/config` in `src/config.ts` in the
  examples. Variables set in the shell win over the file.
- Prefer running the narrowest relevant test/package first before the full workspace test suite.
- Type tests are `*.spec-d.ts` (`*.test-d.ts` in express-extras), with
  `expectTypeOf` and `@ts-expect-error`. Vitest checks them with `tsc` in
  the normal test run. Our own lint rules are in
  `packages/@devmoods/oxc/src/plugin.ts`.

## Example app notes

The example apps are the best integration reference for how the packages fit
together. Pick the one that uses what you change:

- `examples/cabins`: SSR, route loaders, auth with password/Google/magic link,
  Stripe, Faktory jobs, event streams, `postgres-admin`, generated API types.
- `examples/trips`: `sync-engine`, service worker, passwordless auth,
  PostgreSQL jobs, a client-only Vite app.
- `examples/dugnad`: the fate data client and server on express-extras, a
  fate source for `@devmoods/postgres`, live views over PostgreSQL
  `NOTIFY`, login with passkeys, `@devmoods/ui`. `FINDINGS.md` lists what
  was hard.

Key commands (the same in all, except `openapi` and `start:worker`):

- `pnpm --dir examples/cabins run start`
- `pnpm --dir examples/cabins run start:worker`
- `pnpm --dir examples/cabins run manage --help`
- `pnpm --dir examples/cabins run manage migrate up`
- `pnpm --dir examples/cabins run manage seed`
- `pnpm --dir examples/cabins run generate-types`

Local setup usually starts with:

```bash
cd examples/cabins
createdb express_extras_cabins
cp .env.example .env
bin/server manage migrate up
bin/server manage seed
bin/server index --watch
```

Their tests use the built client, so run `build` before `test`. They have no
coverage threshold, unlike the packages.

## Generated and build output

Avoid editing generated output by hand unless the task is specifically about generated artifacts.

Usually generated/build folders:

- `dist/`
- `coverage/`
- `examples/*/dist/`
- `examples/*/coverage/`
- `examples/*/src/types/`
- package-level `dist/` and `coverage/`

Prefer editing `src/` files and then rebuilding if needed.

## Linting and formatting

- Root formatting uses Oxfmt with single quotes.
- Root format glob: `**/*.{js,css,md,ts,tsx}`
- Lint wants blank lines around functions, tests and loops (see "Blank
  lines" in `packages/@devmoods/oxc/README.md`). Add them with
  `pnpm exec oxlint --disable-nested-config --fix <files>`, then
  `pnpm exec oxfmt <files>`. `--fix` also fixes the other rules that have a
  fix, so check the diff.
- Run `pnpm exec oxfmt` from the repo root with repo-relative paths: it
  refuses paths with `..`.

When making code changes:

1. Update the smallest relevant source files.
2. Run targeted tests/lint first.
3. Run broader workspace checks only if the change is cross-cutting.

## Package-specific gotchas

- `@devmoods/express-extras` does not use `express`. It has its own router
  and HTTP layer on `node:http`, and Connect middleware works. Do not add
  `express` or count on Express-only APIs; see "Not like Express 5" in
  `docs/router.md`. Use the Express 5 path syntax: `{/:id}` for optional
  parts, `/*name` for wildcards (`/{*name}` also matches `/`). No `:x?`,
  `*` or `(regex)`: they are read as plain text and do not throw.
  `req.query` is parsed once, so changing `req.url` does not change it.
  `route()` params are `string | string[]` unless typed.
- `config` from express-extras `src/config.ts` (`dist/config.js`) is the
  config definition, not the values. Read values from `config` in
  `@devmoods/config`.
- In production, nginx sends `/analytics.js` straight to the analytics
  service. The empty script in express-extras (`analyticsScript` in
  `before()`, `ANALYTICS_SCRIPT`) is only there so local dev gets no 404.
- express-extras routers: bare `.use()` must always work. Do not add
  `mount()`-like helpers (it was removed as a hack). Always use
  `TypedRouter` (`createRouter()`).
- `@devmoods/postgres-admin` has a different build setup:
  - client: `vite build`
  - server: `tsup-node src/index.ts --format esm`, and `tsc` for the types
- Most other packages build with `tsc`.
- `examples/cabins` builds three pieces: `build:tsc`, `build:client` and
  `build:server`. `examples/trips` has no `build:server`.
- `examples/dugnad` builds the client first: the fate Vite plugin writes
  `.fate/client.generated.ts`, which the client types need. The server is
  built with `tsconfig.build.json`.
- `@devmoods/postgres-admin` tests have no DOM. Render components with
  `renderToStaticMarkup` and `createElement`, and try clicks in a browser.
  `src/web/api.client.ts` reads `document` at import, so mock
  `./api.client.js` or `./queries.js`. Name the file `.spec.ts`, not
  `.spec.tsx`: `tsconfig.json` only leaves out `.spec.ts`, so the types of
  the other end up in `dist/`.
  Put tests that use the database in `src/api`: those files run one at a
  time, the others in parallel (`vite.config.ts`).

## Releases

See `CONTRIBUTING.md`. Each package has its own version. The Release
workflow opens a PR that bumps versions, and the Publish workflow publishes
the new versions from `main` and tags them `@devmoods/<name>@<version>`.

- Do not bump versions or run `npm publish` by hand.
- A failed Publish run is not retried by itself. If only the `publish` job
  failed and the code needs no fix, use "Re-run failed jobs" on that run (for
  30 days): it publishes the files packed from the release commit. Otherwise
  fix it on `main` if needed, then run Publish by hand (`workflow_dispatch`)
  on `main`. That packs what is on `main` now.
- `ENEEDAUTH` in Publish: npm did not accept the login from GitHub. Most often
  the trusted publisher on npm has an old repo name or has expired. Only
  someone with write access on npm can fix that, see `CONTRIBUTING.md`.
- `release.yml` and `publish.yml` call the reusable workflows in
  devmoods/actions. The release logic is there, see its README. Pin them
  to a commit SHA, both to the same one.
- Every package in `packages/@devmoods/*` that is not private is
  published. Give a new package a `repository` with `directory` like the
  other packages, and `"files": ["dist"]`.
- The `files` input in `publish.yml` lists the files every package must
  pack. Update it when a package packs other files. Check with `pnpm pack`.

## Where to look first

For library behavior:

- `packages/@devmoods/express-extras/src`
- `packages/@devmoods/postgres/src`
- `packages/@devmoods/config/src`

For tests and expected behavior:

- `packages/*/src/__tests__`
- `examples/*/src/__tests__`

For realistic usage patterns:

- `examples/*/src`
- `examples/*/db/migrations`
- `README.md` and `docs/`
- `examples/*/README.md`

## Safe agent workflow

- Write English, never Norwegian, also in messages to the user.
- Read the nearest `package.json` before changing a package.
- Check existing tests before inventing patterns.
- Prefer minimal, source-level edits over broad rewrites.
- Do not commit incidental edits to `dist`, `coverage`, or lockstep-generated files unless required.
- Do not post on GitHub yourself (no `gh pr comment`, `gh pr edit`):
  `hagos ship` pushes, posts the replies and updates the PR text.
- Do not commit `.hagos/` files. `.gitignore` has them: do not `git add -f`.
- PR comments: fix a comment when it is right. When you disagree, or it
  needs the owner to decide, say so in the reply instead of changing code.
- Commit messages and PR text must not say a model or tool wrote them: no
  `Co-Authored-By` or `Generated-by` lines, no "Generated with ...", no
  session link.
- If a change affects shared package APIs, inspect the example apps for downstream breakage.
- If a command is expensive, run the narrow package command first and report what you verified.

## Errors and tests

- Do not turn every error from a call into an expected one (`InvalidToken`,
  a `warn`, a 4xx, a retry, a fault the test put in). Check the type or
  status first, like `instanceof DoesNotExistError` or a 503 that only the
  fake sends. Let other errors reach `logger.error` and Sentry, with the
  cause. A database outage in `getUserById` must not log users out with a
  `warn`.
- Each new assertion must be able to fail: break the code once and see the
  test go red. In express-extras, `before()` compares the analytics and
  log-filter paths with `getFullPath(req)` (the full `originalUrl`, not the
  mount-relative `req.path`), so a `before()` mounted at `/off` does not
  serve `/off/analytics.js`, even though its `req.path` is `/analytics.js`.
  In a Quint model, check that each new branch and guard can be reached,
  for example with an invariant that should fail.

## Handy command snippets

```bash
# list workspace packages
find packages -maxdepth 3 -name package.json | sort

# test one package
pnpm --dir packages/@devmoods/express-extras run test --run --coverage

# lint one package
pnpm --dir packages/@devmoods/postgres run lint

# run example management command
pnpm --dir examples/cabins run manage routes

# build just the main package
pnpm --dir packages/@devmoods/express-extras run build
```

## Docs

- `README.md` is short: what the framework is, the packages, a small app, and
  links. Run the steps of the small app when you change them. They must work
  with the packages on npm too, not only with `main`.
- The docs for each feature are in `docs/`, one file per topic. Update the
  one for the code you change.
- Upgrade notes go in `docs/upgrading.md`, under "After <last version>" until
  the release. Do not link to that heading: it is renamed at the release (see
  `CONTRIBUTING.md`).
- The docs follow `main`, not the last release.
- Before you ship, go through each sentence you added or changed in docs,
  comments, upgrade notes and this file, with the code it describes open:
  - Look for a case where it is false: another login provider, a token from
    before a change, a hook that throws, a signal before the app listens.
    Then fix the code, or name the case in the text. "An old login link
    stops working" after a change of email was not the whole truth: a linked
    Google account still logs in.
  - Do not say more than the code does. "Middleware compares paths with
    `getFullPath(req)`" was only true for `before()`.
  - It must match the public types, and a file or function it names must be
    the one that does it.
  - A limit or a change for users that is in the PR text must be in the docs
    or the README of the package too. Users do not read the PR.
- Write docs, comments and test titles in short, plain sentences. Give the
  bound itself ("N calls read it at most N² times"), not a phrase around it.
- Code examples get copied as they are, also those in comments. Each must
  run, and be safe to run:
  - Name every tool the steps use in the list of what you need. Node 26 comes
    without pnpm and Corepack.
  - Do not use a deprecated API. `typescript/no-deprecated` does not look in
    comments and Markdown, so check the docs of the version we use.
  - Show alternatives as alternatives (`// Or, for a RedisJobBackend:`),
    not as lines that read like calls in a row.
  - Check every case the text seems to cover, not only the one you tried.
    In `@devmoods/oxc`, a rule set in `overrides` is not turned off from the
    top-level `rules`.
  - Do not suggest commands with bad side effects for the data at hand,
    like `retry --all` on failed login-code emails.

## Notes on this repo

- A fresh worktree has no `node_modules` and no `dist/`. Run
  `pnpm install && pnpm run build` before a per-package build, lint, test
  or `oxfmt`. `oxlint.config.ts` and `oxfmt.config.ts` import
  `@devmoods/oxc` from `dist/`, so build it first at least.
- Packages import each other from `dist/`. Rebuild a package after you
  change it, before you test or lint one that uses it. Type-aware lint
  rules (like `require-array-sort-compare`) give wrong results until then:
  an unbuilt import is `any`.
- `tsc` and the build skip test files (`*.spec.ts`, `__tests__`), and
  Vitest only checks the types of `*.spec-d.ts` (`*.test-d.ts`). To check the
  types of a test, use a scratch tsconfig that extends the package one and
  includes the test.
- `pnpm run format` also rewrites files that are not formatted on `main`
  (`packages/@devmoods/postgres-admin/src/web/*`). Format only your own
  files: `pnpm exec oxfmt <files>`.
- Postgres tests use `POSTGRES_URL` (from `.env.test`) and the `PG*`
  variables. Some tests in `packages/@devmoods/postgres/src/__tests__/postgres.spec.ts`
  hardcode `localhost:5432` and fail on another port. So does
  `packages/@devmoods/postgres-admin/src/setupTests.global.ts`.
  `@devmoods/postgres` has no `.env.test`: without `POSTGRES_URL` it uses
  the `PG*` defaults, so it needs a database named after your OS user
  (`createdb $(whoami)`).
- If the local Postgres is down, run a throwaway one:
  `initdb -D <scratch>/pg -U postgres --auth=trust` and
  `pg_ctl -D <scratch>/pg -o "-p 5499 -k <scratch>/pg" start`, then run
  the tests with `PGPORT=5499 PGUSER=postgres` and a `POSTGRES_URL` on port 5499.
- Without Postgres or Faktory the full coverage run fails. Add
  `--coverage.reportOnFailure` to still see coverage per file, or limit it
  with `--coverage.include=src/<file>.ts <spec files>`. Without Faktory,
  add `--exclude src/__tests__/faktory.spec.ts` in express-extras.
- The local Faktory can answer on 7419 but be broken (`ERR dial unix
  .../redis.sock`). Then `faktory.spec.ts` and 6 tests in `examples/cabins`
  (`app.test.ts` and `auth.test.ts`) fail, also on `main`. For cabins, set
  `FAKTORY_URL` to a small TCP server that sends `+HI {"v":2}` first and
  then `+OK` for each line it gets.
- Do not start a second `faktory` for tests. It uses `~/.faktory/db` on any
  port, and that is the user's own data.
- `pnpm run -r test` stops at the first package that fails, and with
  `--no-bail` it still skips the packages that depend on it. Run those one by
  one with `pnpm --dir <path> run test --run --coverage`.
- To log in to an example app in a browser, read the email. With `EMAIL_DIR` in
  `.env` (it is in `.env.example`), find the file with
  `grep -l '^To: .*<email>' .cache/emails/*.txt | tail -1` in the folder of the
  app. Else it is in Mailpit (SMTP on 1025, API on 8025). Find the
  ID with
  `curl 'http://localhost:8025/api/v1/search?query=to:<email>&limit=1'`, then
  read `.Text` of `http://localhost:8025/api/v1/message/<ID>`. Cabins only
  sends emails when its worker runs. An address gets 5 login emails per 15
  minutes.
- `verify` and `liveness` in the `check.sh` files in `specs/` need Java 17 or
  newer. On macOS, `/usr/bin/java` is there also without Java. Then unpack a
  Temurin JDK 21 from `api.adoptium.net` in a scratch folder, and set
  `JAVA_HOME` to its `Contents/Home` and `PATH` to `$JAVA_HOME/bin:$PATH`.
- macOS has no `shuf`: use `sort -R | head -1`.
- zsh does not split `$files` into words. Run commands that need it with
  `bash -c`.
- These express-extras tests can fail under full-suite load and pass
  alone: `redis.spec.ts` (late reply of a timed-out command),
  `postgresJobs.spec.ts` (an idle Postgres worker does not poll) and
  `resources.spec.ts`. Rerun them alone before you blame your change.
  The same goes for the `examples/dugnad` tests in a full `pnpm run test`,
  "keeps hearing other tabs when one closes" and "with IndexedDB, a listener
  that throws does not stop the others" in sync-engine `store.spec.ts`,
  "stoppable.inspect() with inflight request" in express-extras
  `listen.spec.ts`, "the device is only cleared when the server has logged
  out" in trips, "app integration" in postgres-admin, the tests that
  `specs/check-traces.sh` runs, and timeouts in
  `createTestPostgres` in `@devmoods/postgres`. A coverage
  run of express-extras can miss lines in `src/http/trie.ts` from the
  random seed of `trie.property.spec.ts`: rerun before you look for a gap.
  When the load is high (check `uptime`), add
  `--testTimeout=60000 --hookTimeout=60000`.
- express-extras modules must not read the config at import: tools import
  them without `loadConfig()` (see `src/__tests__/import.spec.ts`). The lint
  rule `devmoods/no-config-at-import` reports it in `packages/*/src`. Scripts
  call `loadConfig(config)` before they use them. To test without a config:
  `resetConfig(); vi.resetModules(); await import(...)`, and `loadConfig(config)`
  in `afterEach`.
- A script that runs built express-extras outside Vitest calls
  `loadConfig(config)` from `@devmoods/config`, with `config` from
  `@devmoods/express-extras/config`, before it calls anything else, like
  `impress()`. Else it throws "access before init". `impress()` has no `listen()`: use
  `createServer(app)` from `node:http`.
- A Hagos worktree sets `PORT` (like 3010) in the shell, and it wins over
  `.env`. To run a second app next to it, set `PORT=<other>` (and
  `VITE_PORT` and `PUBLIC_URL` for trips and dugnad). The express-extras
  tests set `PORT=0` in `vitest.config.ts`.
- Node 26 runs `.ts` files directly, so a scratch script needs no build.
  Files in `src/` import each other as `./x.js`, so only a file without
  relative imports runs from `src/`, like `@devmoods/oxc/src/plugin.ts`,
  which oxlint loads as a JS plugin in its tests.
- In Quint, `run`, `all` and `next` are keywords: they can not be names of
  params, fields or values.
