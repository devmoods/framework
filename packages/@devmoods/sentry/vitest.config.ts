import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globals: true,
    restoreMocks: true,
    coverage: {
      thresholds: {
        100: true,
      },
    },
  },
});
