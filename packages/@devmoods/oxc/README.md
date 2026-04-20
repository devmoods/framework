# @devmoods/oxc

Shared `oxfmt` and `oxlint` configs for Devmoods projects.

## Install

```bash
pnpm add -D @devmoods/oxc oxfmt oxlint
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
