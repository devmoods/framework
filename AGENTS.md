# AGENTS.md

Tips and tricks for coding agents working in this monorepo.

## Repository shape

- Package manager: `pnpm`
- Workspace file: `pnpm-workspace.yaml`
- Monorepo packages live under `packages/@devmoods/*`
- Runnable example app lives in `example/`
- Main library package: `packages/@devmoods/express-extras`

Current workspace packages:

- `packages/@devmoods/config`
- `packages/@devmoods/express-extras`
- `packages/@devmoods/observability`
- `packages/@devmoods/postgres`
- `packages/@devmoods/postgres-admin`
- `packages/@devmoods/sentry`
- `packages/@devmoods/sync-engine`
- `example`

## High-signal commands

Run these from the repo root unless noted otherwise:

- Install deps: `pnpm install`
- Build everything: `pnpm run build`
- Lint everything: `pnpm run lint`
- Test everything: `pnpm run test`
  - Make sure the test `--coverage` is always 100%. The CI will FAIL if not.
- Format repo: `pnpm run format`
- Start example app in watch mode: `pnpm run start`
- Start example worker: `pnpm run start:worker`

Useful per-package patterns:

- Most packages support: `pnpm --dir <path> run lint`
- Most packages support: `pnpm --dir <path> run test --run --coverage`
- Most packages support: `pnpm --dir <path> run build`

Examples:

- `pnpm --dir packages/@devmoods/express-extras run test --run --coverage`
- `pnpm --dir packages/@devmoods/postgres run test --run --coverage``
- `pnpm --dir example run manage routes`
- `pnpm --dir example run manage migrate up`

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
- The repo targets modern Node. CI runs on Node `24.x`, `25.x`, and `26.x`.
- `@devmoods/express-extras`, `@devmoods/postgres`, and related packages declare `node >=20 <27`.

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

- `express_extras_example_app`
- `express_extras_example_app_test`

Practical advice:

- If a test touches Postgres, Redis, jobs, auth, or the example app, expect environment/setup requirements.
- Package test scripts often load `.env.test` automatically via `DOTENV_CONFIG_PATH=.env.test`.
- Prefer running the narrowest relevant test/package first before the full workspace test suite.

## Example app notes

The example app is the best integration reference for how the packages fit together.

Key commands:

- `pnpm --dir example run start`
- `pnpm --dir example run start:worker`
- `pnpm --dir example run manage --help`
- `pnpm --dir example run manage migrate up`
- `pnpm --dir example run openapi`

Local setup usually starts with:

```bash
cd example
cp .env.example .env
bin/server manage migrate up
bin/server index --watch
```

## Generated and build output

Avoid editing generated output by hand unless the task is specifically about generated artifacts.

Usually generated/build folders:

- `dist/`
- `coverage/`
- `example/dist/`
- `example/coverage/`
- package-level `dist/` and `coverage/`

Prefer editing `src/` files and then rebuilding if needed.

## Linting and formatting

- Root formatting uses Oxfmt with single quotes.
- Root format glob: `**/*.{js,css,md,ts,tsx}`
- Example app has its own broader format glob including `mjs`, `mts`, `scss`, `html`, and `yml`.

When making code changes:

1. Update the smallest relevant source files.
2. Run targeted tests/lint first.
3. Run broader workspace checks only if the change is cross-cutting.

## Package-specific gotchas

- `@devmoods/express-extras` officially supports Express 4.x, not Express 5.x.
- `@devmoods/postgres-admin` has a different build setup:
  - client: `vite build`
  - server: `tsup-node src/index.ts --format esm --dts`
- Most other packages build with `tsc`.
- `example` builds three pieces:
  - `build:tsc`
  - `build:client`
  - `build:server`

## Where to look first

For library behavior:

- `packages/@devmoods/express-extras/src`
- `packages/@devmoods/postgres/src`
- `packages/@devmoods/config/src`

For tests and expected behavior:

- `packages/*/src/__tests__`
- `example/src/__tests__`

For realistic usage patterns:

- `example/src`
- `example/db/migrations`
- `README.md`
- `example/README.md`

## Safe agent workflow

- Read the nearest `package.json` before changing a package.
- Check existing tests before inventing patterns.
- Prefer minimal, source-level edits over broad rewrites.
- Do not commit incidental edits to `dist`, `coverage`, or lockstep-generated files unless required.
- If a change affects shared package APIs, inspect the example app for downstream breakage.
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
pnpm --dir example run manage routes

# build just the main package
pnpm --dir packages/@devmoods/express-extras run build
```
