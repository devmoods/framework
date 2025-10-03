import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    coverage: {
      thresholds: {
        statements: 95,
        functions: 98,
        branches: 95,
        lines: 95,
      },
    },
  },
});
