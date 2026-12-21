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
  CI does run
  `specs/postgres-transactions/check.sh traces`: it checks each
  `postgres.transaction()` in the tests of postgres, fate, sync-engine,
  postgres-admin and express-extras against the model. A test that mocks
  `query()` must call `tx.trace({ step: 'outOfModel', reason })`.
  It runs `specs/lifecycle/check.sh traces` too: each Postgres and Redis
  event stream backend in the express-extras tests against `pubsub.qnt`,
  and each app (`start()` and the shutdown) against `resources.qnt`. A
  test whose fakes answer out of order calls `outOfModel(backend, reason)`
  from `src/__tests__/pubsubOutOfModel.ts`. And `specs/jobs/check.sh traces`:
  each `PostgresJobBackend` and `RedisJobBackend` in each express-extras test
  against its model. A test that changes jobs by hand calls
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

- PostgreSQL on `localhost:5432`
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
  `NOTIFY`, `@devmoods/ui`. `FINDINGS.md` lists what was hard.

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
- express-extras routers: bare `.use()` must always work. Do not add
  `mount()`-like helpers (it was removed as a hack). Always use
  `TypedRouter` (`createRouter()`).
- `@devmoods/postgres-admin` has a different build setup:
  - client: `vite build`
  - server: `tsup-node src/index.ts --format esm --dts`
- Most other packages build with `tsc`.
- `examples/cabins` builds three pieces: `build:tsc`, `build:client` and
  `build:server`. `examples/trips` has no `build:server`.
- `examples/dugnad` builds the client first: the fate Vite plugin writes
  `.fate/client.generated.ts`, which the client types need. The server is
  built with `tsconfig.build.json`.

## Releases

See `CONTRIBUTING.md`. Each package has its own version. The Release
workflow opens a PR that bumps versions, and the Publish workflow publishes
the new versions from `main` and tags them `@devmoods/<name>@<version>`.

- Do not bump versions or run `npm publish` by hand.
- A failed Publish run is not retried by itself. Fix it on `main` if
  needed, then run Publish by hand (`workflow_dispatch`) on `main`.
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

- Read the nearest `package.json` before changing a package.
- Check existing tests before inventing patterns.
- Prefer minimal, source-level edits over broad rewrites.
- Do not commit incidental edits to `dist`, `coverage`, or lockstep-generated files unless required.
- Do not post on GitHub yourself (no `gh pr comment`, `gh pr edit`):
  `hagos ship` pushes, posts the replies and updates the PR text.
- If a change affects shared package APIs, inspect the example apps for downstream breakage.
- If a command is expensive, run the narrow package command first and report what you verified.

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

- `README.md` is short: what the library is, a small example, and links.
- The docs for each feature are in `docs/`, one file per topic. Update the
  one for the code you change.
- Upgrade notes go in `docs/upgrading.md`, under "After <last version>" until
  the release. Do not link to that heading: it is renamed at the release (see
  `CONTRIBUTING.md`).
- The docs follow `main`, not the last release.
- Code examples get copied as they are. Each must run, and be safe to run:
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
- `pnpm run format` also rewrites files that are not formatted on `main`
  (`packages/@devmoods/postgres-admin/src/web/*`). Format only your own
  files: `pnpm exec oxfmt <files>`.
- Postgres tests use `POSTGRES_URL` (from `.env.test`) and the `PG*`
  variables. Some tests in `packages/@devmoods/postgres/src/__tests__/postgres.spec.ts`
  hardcode `localhost:5432` and fail on another port.
- If the local Postgres is down, run a throwaway one:
  `initdb -D <scratch>/pg -U postgres --auth=trust` and
  `pg_ctl -D <scratch>/pg -o "-p 5499 -k <scratch>/pg" start`, then run
  the tests with `PGPORT=5499 PGUSER=postgres` and a `POSTGRES_URL` on port 5499.
- Without Postgres or Faktory the full coverage run fails. Add
  `--coverage.reportOnFailure` to still see coverage per file, or limit it
  with `--coverage.include=src/<file>.ts <spec files>`.
- These express-extras tests can fail under full-suite load and pass
  alone: `redis.spec.ts` (late reply of a timed-out command),
  `postgresJobs.spec.ts` (an idle Postgres worker does not poll) and
  `resources.spec.ts`. Rerun them alone before you blame your change.
- express-extras modules must not read the config at import: tools import
  them without `loadConfig()` (see `src/__tests__/import.spec.ts`). The lint
  rule `devmoods/no-config-at-import` reports it in `packages/*/src`. Scripts
  call `loadConfig(config)` before they use them. To test without a config:
  `resetConfig(); vi.resetModules(); await import(...)`, and `loadConfig(config)`
  in `afterEach`.
