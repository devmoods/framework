/// <reference types="vitest" />

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import babel from '@rolldown/plugin-babel';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig, normalizePath, type UserConfig } from 'vite';

import { importOptional } from '../importOptional.js';
import { readEnv } from '../utils.js';

const require = createRequire(import.meta.url);

/**
 * The default `allowedHosts` of `defineViteConfig()`: localhost, the project
 * folder as `<project>.local` and `<project>.test` (puma-dev), and all
 * subdomains of them. In a git worktree under `<project>/.worktrees/<name>`
 * the project folder is used, so `<name>.<project>.local` works too.
 *
 * Tailnet hosts (`<machine>.<tailnet>.ts.net`) are allowed as well, so an
 * app shared with `tailscale serve` is not met with "Blocked request".
 */
export function getAllowedHosts(cwd = process.cwd()) {
  const parts = cwd.replace(/[\\/]+$/, '').split(path.sep);
  const worktrees = parts.lastIndexOf('.worktrees');
  const project =
    worktrees > 0 && worktrees === parts.length - 2
      ? parts[worktrees - 1]
      : parts[parts.length - 1];

  return [
    'localhost',
    '127.0.0.1',
    // A leading dot allows the host itself and its subdomains
    `.${project}.local`,
    `.${project}.test`,
    // Tailscale, like https://machine.tailnet.ts.net:8444
    '.ts.net',
  ];
}

/**
 * What the dev server does not watch, on top of the Vite defaults: the git
 * worktrees under `<project>/.worktrees`. Without it, a changed
 * `tsconfig.json` in a worktree makes the main dev server do a full reload.
 *
 * Only the folder right under the project root is ignored. Chokidar matches
 * absolute paths, so a plain `**\/.worktrees/**` would ignore every file when
 * the dev server itself runs inside a worktree.
 *
 * It is a function and not a glob, because chokidar turns `\` into `/` in
 * glob strings. An escaped root with glob characters, like `my(app)`, would
 * then never match.
 */
export function getWatchIgnored(cwd = process.cwd()) {
  const worktrees = `${normalizePath(cwd)}/.worktrees`;
  return [
    (file: string) => file === worktrees || file.startsWith(`${worktrees}/`),
  ];
}

/**
 * `reactCompilerPreset()` from @vitejs/plugin-react 6.3 gives Babel a path
 * to a preset file that calls `import.meta.resolve`. Babel loads it with
 * `require()`. When the server runs under tsx (Vite in middleware mode),
 * tsx compiles that file to CJS, where `import.meta.resolve` does not
 * exist, and every client file fails to transform. An inline preset is
 * never loaded from disk, so it works in both cases.
 */
export function getReactCompilerPreset() {
  return {
    ...reactCompilerPreset(),
    preset: () => ({
      plugins: [
        [require.resolve('babel-plugin-react-compiler'), {}] as [
          string,
          object,
        ],
      ],
    }),
  };
}

export interface DefineViteConfigOptions {
  base?: string;
  ssr?: boolean;
  analyze?: boolean;
  /**
   * The hosts the dev server answers on, besides localhost, `*.localhost` and
   * IP addresses, which Vite always allows. See `server.allowedHosts` in
   * Vite. Pass `[]` for only those, or `true` for all hosts.
   *
   * Defaults to `getAllowedHosts()`: `<project>.local`, `<project>.test` and
   * Tailscale hosts.
   */
  allowedHosts?: string[] | true;
  /**
   * Paths the dev server sends to the app on `PORT`. Not used with `ssr`,
   * where the app runs Vite.
   *
   * Defaults to `['/api']`.
   */
  proxy?: string[];
}

export function defineViteConfig({
  base = '/',
  ssr = false,
  analyze = readEnv.boolean('VITE_ANALYZE', false),
  allowedHosts = getAllowedHosts(),
  proxy = ['/api'],
}: DefineViteConfigOptions): UserConfig {
  const watch = { ignored: getWatchIgnored() };

  /* v8 ignore next -- @preserve */
  const globalSetup = existsSync(path.resolve('./src/setupTests.global.ts'))
    ? [path.resolve('./src/setupTests.global.ts')]
    : undefined;

  /* v8 ignore next -- @preserve */
  const setupFiles = existsSync(path.resolve('./src/setupTests.ts'))
    ? [path.resolve('./src/setupTests.ts')]
    : undefined;

  const port = readEnv.number('VITE_PORT', 5173);
  return defineConfig({
    plugins: [
      react(),
      babel({
        presets: [getReactCompilerPreset()],
      }),
      // Only loaded when analyzing, so apps do not need sonda otherwise
      analyze &&
        importOptional(
          'sonda',
          () => import('sonda/vite'),
          'Bundle analysis (VITE_ANALYZE)',
        ).then(({ default: Sonda }) =>
          Sonda({ open: false, deep: true, sources: true }),
        ),
    ],
    base,
    build: {
      chunkSizeWarningLimit: 750,
      manifest: true,
      sourcemap: analyze,
      // Set via cli arg --outDir for ssr
      outDir: ssr ? undefined : 'dist/client',
      rolldownOptions: ssr
        ? {
            input: {
              index: path.resolve(process.cwd(), 'src/entry-client.tsx'),
            },
          }
        : {
            input: {
              index: path.resolve(process.cwd(), 'index.html'),
            },
          },
    },
    server: !ssr
      ? {
          host: readEnv('VITE_HOST', '0.0.0.0'),
          port,
          strictPort: true,
          origin: readEnv('VITE_ORIGIN', `http://localhost:${port}`),
          proxy: Object.fromEntries(
            proxy.map((prefix) => [
              prefix,
              `http://localhost:${readEnv.number('PORT', 4000)}`,
            ]),
          ),
          allowedHosts,
          watch,
        }
      : { allowedHosts, watch },
    ssr: ssr
      ? {
          noExternal: [],
        }
      : undefined,
    // @ts-expect-error i dont know
    test: {
      setupFiles,
      globalSetup,
      include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
      globals: true,
      restoreMocks: true,
    },
  });
}
