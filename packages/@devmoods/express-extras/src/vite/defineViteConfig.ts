/// <reference types="vitest" />

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import react from '@vitejs/plugin-react';
import Sonda from 'sonda/vite';
import { defineConfig, type UserConfig } from 'vite';

import { readEnv } from '../utils.js';

export function defineViteConfig({
  base = '',
  reactCompiler = false,
  ssr = false,
  analyze = readEnv.boolean('VITE_ANALYZE', false),
}: {
  base?: string;
  reactCompiler?: boolean;
  ssr?: boolean;
  analyze?: boolean;
}): UserConfig {
  const allowedHosts = [
    'localhost',
    '127.0.0.1',
    // Support puma-dev by default
    `${process.cwd().split('/').pop()}.local`,
    `${process.cwd().split('/').pop()}.test`,
  ];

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
      react({
        ...(reactCompiler
          ? {
              babel: {
                plugins: ['babel-plugin-react-compiler'],
              },
            }
          : {}),
      }),
      Sonda({
        enabled: analyze,
        open: false,
        deep: true,
        sources: true,
      }),
    ],
    base,
    build: {
      chunkSizeWarningLimit: 750,
      manifest: true,
      sourcemap: analyze,
      // Set via cli arg --outDir for ssr
      outDir: ssr ? undefined : 'dist/client',
      rollupOptions: ssr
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
          proxy: {
            '/api': `http://localhost:${readEnv.number('PORT', 4000)}`,
            '/analytics.js': `http://localhost:${readEnv.number('PORT', 4000)}`,
          },
          allowedHosts,
        }
      : { allowedHosts },
    ssr: ssr
      ? {
          noExternal: ['react-helmet-async'],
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
