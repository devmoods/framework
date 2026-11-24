# @devmoods/oxc

Shared `oxfmt` and `oxlint` configs for Devmoods projects.

## Install

```bash
pnpm add -D @devmoods/oxc oxfmt oxlint oxlint-tsgolint
```

## Setup

Create an `oxfmt.config.ts` at the root of your project:

```ts
import { oxfmtConfig } from '@devmoods/oxc';
import { defineConfig } from 'oxfmt';

export default defineConfig({ ...oxfmtConfig });
```

Create an `oxlint.config.ts`:

```ts
import { oxlintConfig } from '@devmoods/oxc';
import { defineConfig } from 'oxlint';

export default defineConfig({ ...oxlintConfig });
```

The shared lint config ignores generated `api-gen` output by default.

Linting is type-aware (`options.typeAware`), so rules that need type
information run too: using anything marked `@deprecated` is an error
(`typescript/no-deprecated`), and so is a promise without `await` in
`*.spec.*` and `*.test.*` files (`typescript/no-floating-promises`). It runs
`tsgolint` from `oxlint-tsgolint`, which pnpm installs as a peer dependency, and
it needs a `tsconfig.json`.

oxlint only accepts `options.typeAware` in the root config. In a monorepo that
lints from the root and also has configs in its packages, lint from the root
with `oxlint --disable-nested-config .`.

## CLI usage

```bash
oxfmt .
oxlint .
```

## package.json scripts

```json
{
  "scripts": {
    "format": "oxfmt .",
    "lint": "oxlint ."
  }
}
```

For monorepos, a root script can run once across the whole repository, while package-local scripts can still exist for targeted runs.
