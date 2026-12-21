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

In `*.spec.*` and `*.test.*` files, and in type tests (`*.spec-d.*` and
`*.test-d.*`), `test.only` and two tests with the same name are errors too.

oxlint only accepts `options.typeAware` in the root config. In a monorepo that
lints from the root and also has configs in its packages, lint from the root
with `oxlint --disable-nested-config .`.

## Blank lines

These rules want a blank line, and `oxlint --fix .` adds it:

- `import/newline-after-import`: after the imports. A comment line right
  after them counts as the gap.
- `vitest/padding-around-all`, in test files: around tests, suites (`describe`)
  and hooks (`beforeEach` and the others), and around a group of `expect()`.
  It works for Playwright's `test.describe()` and `test.beforeEach()` too.
- `devmoods/padding-between-functions` and `devmoods/padding-before-loops`,
  see [Our own rules](#our-own-rules).

The fixes of these rules only add blank lines, so run `oxfmt .` after, as
usual. Oxfmt keeps one blank line. But `oxlint --fix` fixes every rule that has
a fix, like `consistent-type-imports` and `prefer-template`, and those change
code. To get only blank lines, fix the other errors first, so `oxlint .`
reports only the blank line rules. The rules are off in generated `*.gen*`
files, also in generated tests like `*.gen.spec.ts`.

In a test file, an import right before a test, suite, hook or `expect()` is
reported twice, by `newline-after-import` and by `padding-around-all`. The
fix adds one blank line.

The two built-in rules add a `\n` also in a file with `\r\n` line endings.
Oxfmt makes every line ending `\n` (`endOfLine`), so this only shows in a
file that is not formatted.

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

- `devmoods/padding-between-functions` is on. It wants a blank line between
  two functions when one of them has more than one line: function
  declarations, `const f = () => {}` and `const f = function () {}`, and in
  a class, methods and fields with a function. Functions on one line each can
  stay together:

  ```ts
  const one = () => 1;
  const two = () => 2;

  function three() {
    return 3;
  }
  ```

  Overloads, and a getter and its setter, stay together too. Methods in an
  object are not checked.

- `devmoods/padding-before-loops` is on. It wants a blank line between
  variable declarations and a loop after them (`for`, `while` and
  `do ... while`):

  ```ts
  const items = await list();
  let count = 0;

  for (const item of items) {
    count += item.count;
  }
  ```

  The fixes of both rules add the blank line after the line the code before
  ends on, with the comment at the end of that line. A comment above the code
  after stays with it. The new line gets the line ending of the line before.
  When the two are on one line, there is no fix: Oxfmt puts them on two lines
  first.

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

A rule from a plugin, like `import/` or `vitest/`, is only turned off when the
override names the plugin too.

The blank line rules came after 0.7.0. To add the blank lines, run
`oxlint --fix .` (`oxlint --disable-nested-config --fix .` in a monorepo),
then `oxfmt .`. It also fixes the other rules that have a fix, so check that
`oxlint .` reports nothing else first. To turn them off:

```ts
export default defineConfig({
  ...oxlintConfig,
  overrides: [
    ...(oxlintConfig.overrides ?? []),
    {
      files: ['**/*'],
      plugins: ['import', 'vitest'],
      rules: {
        'import/newline-after-import': 'off',
        'vitest/padding-around-all': 'off',
        'devmoods/padding-between-functions': 'off',
        'devmoods/padding-before-loops': 'off',
      },
    },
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
