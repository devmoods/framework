import * as path from 'node:path';

import { defineViteConfig } from '@devmoods/express-extras/vite';
import { mergeConfig, defineConfig } from 'vite';

export default mergeConfig(
  defineViteConfig({
    ssr: false,
    reactCompiler: true,
  }),
  defineConfig({
    build: {
      rollupOptions: {
        input: {
          index: path.resolve(process.cwd(), '_index.html'),
        },
      },
    },
  }),
);
