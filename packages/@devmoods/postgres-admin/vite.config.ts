import * as path from 'node:path';

import { defineViteConfig } from '@devmoods/express-extras/vite';
import { mergeConfig, defineConfig } from 'vite';

export default mergeConfig(
  defineViteConfig({
    // Served under any path the app chooses, so asset paths must be relative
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
