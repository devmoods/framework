# Vite and build tools

## Client builds

`defineViteConfig()` from `@devmoods/express-extras/vite` uses `base: '/'`,
like Vite itself. Asset paths are then absolute, so nested URLs like `/trips/1`
work in a client-only app. For an app on a sub path, set `base: '/my-path/'`.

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
