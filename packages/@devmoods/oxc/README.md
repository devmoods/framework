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
information run too. For example, these are errors:

- using anything marked `@deprecated` (`typescript/no-deprecated`)
- a promise that is not awaited, returned or marked with `void`
  (`typescript/no-floating-promises`)
- `return promise` in a `try` block, where the `catch` never sees the
  rejection (`typescript/return-await`)
- a `switch` over a union that misses a member
  (`typescript/switch-exhaustiveness-check`)
- `sort()` of numbers without a compare function
  (`typescript/require-array-sort-compare`)

It runs `tsgolint` from `oxlint-tsgolint`, which pnpm installs as a peer
dependency, and it needs a `tsconfig.json`.

In `*.spec.*` and `*.test.*` files, `test.only` and two tests with the same
name are errors too.

oxlint only accepts `options.typeAware` in the root config. In a monorepo that
lints from the root and also has configs in its packages, lint from the root
with `oxlint --disable-nested-config .`.

## Upgrading

A new version can turn on more rules, so `oxlint .` can give new errors after
an upgrade. Fix them, or turn a rule off in your own config:

```ts
export default defineConfig({
  ...oxlintConfig,
  rules: { ...oxlintConfig.rules, 'react/no-array-index-key': 'off' },
});
```

Some rules, like `no-console`, are set in `overrides`, which run after the
top-level `rules`. Turn those off in an override of your own:

```ts
export default defineConfig({
  ...oxlintConfig,
  overrides: [
    ...(oxlintConfig.overrides ?? []),
    { files: ['**/*'], rules: { 'no-console': 'off' } },
  ],
});
```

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
