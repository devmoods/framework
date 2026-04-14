# @devmoods/oxc

Shared `oxfmt` and `oxlint` configs for Devmoods projects.

The initial config was copied from `../ui` and packaged for reuse.

## Install

```bash
pnpm add -D @devmoods/oxc oxfmt oxlint
```

## CLI usage

```bash
oxfmt --config ./node_modules/@devmoods/oxc/oxfmt.json .
oxlint --config ./node_modules/@devmoods/oxc/oxlint.json .
```

## package.json scripts

```json
{
  "scripts": {
    "format": "oxfmt --config ./node_modules/@devmoods/oxc/oxfmt.json .",
    "lint": "oxlint --config ./node_modules/@devmoods/oxc/oxlint.json ."
  }
}
```

For monorepos, a root script can run once across the whole repository, while package-local scripts can still exist for targeted runs.

## Programmatic paths

```js
import { oxfmtConfigPath, oxlintConfigPath } from '@devmoods/oxc';
```
