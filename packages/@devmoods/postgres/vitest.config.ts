import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globals: true,
    coverage: {
      thresholds: { 100: true },
    },
  },
});
