# Vite and build tools

## Client builds

`defineViteConfig()` from `@devmoods/express-extras/vite` uses `base: '/'`,
like Vite itself. Asset paths are then absolute, so nested URLs like `/trips/1`
work in a client-only app. For an app on a sub path, set `base: '/my-path/'`.

## Dev server

The dev server answers on localhost, `*.localhost` and IP addresses, like Vite
itself, and on the hosts of `getAllowedHosts()`: `<project>.local`,
`<project>.test` (puma-dev) and Tailscale hosts (`*.ts.net`), where
`<project>` is the project folder. Set `allowedHosts` to use other hosts in
place of these, or `[]` for only the Vite ones:

```ts
import {
  defineViteConfig,
  getAllowedHosts,
} from '@devmoods/express-extras/vite';

export default defineViteConfig({
  allowedHosts: [...getAllowedHosts(), 'dev.example.com'],
});
```

In a client-only app, the dev server sends `/api` to the app on `PORT`. Set
`proxy` to send other paths too, like `proxy: ['/api', '/analytics.js']`.

## Plugins that write code

`defineViteConfig()` returns a normal Vite config. Add your own plugins to
its `plugins`:

```ts
const config = defineViteConfig({ ssr: true });

export default {
  ...config,
  plugins: [...(config.plugins ?? []), myPlugin()],
} satisfies UserConfig;
```

A plugin can write code that your other code imports, like the `.fate/`
folder of the fate plugin. `tsc` then fails until the plugin has run, so run
`vite build` before `tsc` in the `build` script. If the server code does not
use the generated code, a `tsconfig.build.json` for the server that leaves it
out also works.

## Build tools are optional

The running server does not need Vite or the OpenAPI generator, so they are
optional peer dependencies, and `pnpm prune --prod` removes them. Add what you
use to the `devDependencies` of your app:

| You use                                          | Add to `devDependencies`                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `defineViteConfig()` (`vite build`, Vitest)      | `vite` (8 or newer), `@vitejs/plugin-react`, `@rolldown/plugin-babel`, `babel-plugin-react-compiler` |
| The Vite dev server (`VITE_USE_DEV_SERVER=true`) | `vite`                                                                                               |
| Bundle analysis (`VITE_ANALYZE=true`)            | `sonda`                                                                                              |
| The `generate-api` management command            | `@hey-api/openapi-ts`, `typescript` (6, not 7)                                                       |

```bash
pnpm add -D vite @vitejs/plugin-react @rolldown/plugin-babel babel-plugin-react-compiler @hey-api/openapi-ts typescript@6
```

If one is missing, the error names the package.
