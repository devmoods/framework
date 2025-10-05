import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    coverage: {
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 99,
        lines: 100,
      },
    },
  },
});
