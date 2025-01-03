/// <reference types="vitest" />

import * as path from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, type UserConfig } from 'vite';

import { readEnv } from '../utils.js';

export function defineViteConfig({
  base = '',
  reactCompiler = false,
  ssr = false,
}: {
  base?: string;
  reactCompiler?: boolean;
  ssr?: boolean;
}): UserConfig {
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
    ],
    base,
    build: {
      chunkSizeWarningLimit: 750,
      manifest: true,
      rollupOptions: {
        input: {
          index: path.resolve(process.cwd(), 'src/entry-client.tsx'),
        },
      },
    },
    server: !ssr
      ? {
          host: readEnv('VITE_HOST', '0.0.0.0'),
          port,
          strictPort: true,
          origin: readEnv('VITE_ORIGIN', `http://localhost:${port}`),
        }
      : undefined,
    ssr: {
      noExternal: ['react-helmet-async'],
    },
    test: {
      setupFiles: ['./src/setupTests'],
      include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
      globals: true,
    },
    css: {
      preprocessorOptions: {
        scss: {
          api: 'modern-compiler',
        },
      },
    },
  });
}
