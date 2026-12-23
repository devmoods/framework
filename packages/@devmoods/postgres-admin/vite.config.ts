import * as path from 'node:path';

import { defineViteConfig } from '@devmoods/express-extras/vite';
import { mergeConfig } from 'vite';
import { defineConfig } from 'vitest/config';

// For tests only. The config runs in the main process, before the test
// workers start, and they get its process.env. Variables that are set
// already win.
if (process.env.VITEST) {
  process.loadEnvFile('.env.test');
}

export default mergeConfig(
  defineViteConfig({
    // Served under any path the app chooses, so asset paths are relative.
    // The <base href> in _index.html makes them resolve from the mount path,
    // also on a reload of a nested URL like /admin/public.users/edit/1.
    base: '',
    ssr: false,
  }),
  defineConfig({
    test: {
      // They share a database, and pg-structure fails when another test file
      // drops a table while it reads the tables.
      fileParallelism: false,
    },
    build: {
      rolldownOptions: {
        input: {
          index: path.resolve(process.cwd(), '_index.html'),
        },
      },
    },
  }),
);
