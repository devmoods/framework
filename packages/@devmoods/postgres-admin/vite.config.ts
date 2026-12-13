import * as path from 'node:path';

import { defineViteConfig } from '@devmoods/express-extras/vite';
import { mergeConfig, defineConfig } from 'vite';

// For tests only. The config runs in the main process, before the test
// workers start, and they get its process.env. Variables that are set
// already win.
if (process.env.VITEST) {
  process.loadEnvFile('.env.test');
}

export default mergeConfig(
  defineViteConfig({
    // Served under any path the app chooses, so asset paths must be relative.
    // A reload on nested URLs like /users/edit/1 is still broken: it needs a
    // <base href> with the mount path in _index.html.
    base: '',
    ssr: false,
  }),
  defineConfig({
    build: {
      rolldownOptions: {
        input: {
          index: path.resolve(process.cwd(), '_index.html'),
        },
      },
    },
  }),
);
