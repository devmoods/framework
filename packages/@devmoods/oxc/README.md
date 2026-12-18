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

`any` (`typescript/no-explicit-any`) and the `{}` type
(`typescript/no-empty-object-type`) are errors too. An empty interface that
extends one other type is allowed, so you can add to an interface from another
module:

```ts
declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof appConfig> {}
}
```

In generated `*.gen*` files, like the ones from the postgres type generator,
`any` and `{}` are allowed.

In `*.spec.*` and `*.test.*` files, `test.only` and two tests with the same
name are errors too.

oxlint only accepts `options.typeAware` in the root config. In a monorepo that
lints from the root and also has configs in its packages, lint from the root
with `oxlint --disable-nested-config .`.

## Our own rules

The config loads a JS plugin, `devmoods`, with rules of our own. JS plugins
are new in oxlint, so this needs `oxlint` 1.97.0 or newer.

- `devmoods/sql-raw-literal` is on. `sql.raw()` puts its text in the SQL as it
  is, so it only takes a string literal, or `a ? 'DESC' : 'ASC'` with literals.
  Put values in the `sql` template, or use `sql.identifier()` or
  `sql.literal()`. If the text is safe, disable the rule on that line and say
  why:

  ```ts
  // oxlint-disable-next-line devmoods/sql-raw-literal -- parseOrderBy() gives 'ASC' or 'DESC'
  sql`ORDER BY id ${sql.raw(order.direction)}`;
  ```

- `devmoods/no-config-at-import` is off. It reports reads of `config` from
  `@devmoods/config` that run when the module is imported, outside of a
  function. Tools like Vite plugins and code generators import code without
  `loadConfig()`, and such a read throws. Turn it on where that matters:

  ```ts
  export default defineConfig({
    ...oxlintConfig,
    overrides: [
      ...(oxlintConfig.overrides ?? []),
      {
        files: ['src/**'],
        rules: { 'devmoods/no-config-at-import': 'error' },
      },
    ],
  });
  ```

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
