import { defineConfig } from 'vitest/config';

// eslint-disable-next-line import/no-default-export
export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests'],
    globals: true,
    coverage: {
      thresholds: {
        lines: 100,
        branches: 100,
        statements: 100,
        functions: 100,
      },
    },
  },
});
