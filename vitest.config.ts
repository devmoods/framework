import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests'],
    coverage: {
      lines: 100,
      branches: 100,
      statements: 100,
      functions: 100,
    },
  },
});
