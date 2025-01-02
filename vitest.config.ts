import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests'],
    globals: true,
    coverage: {
      thresholds: { 100: true },
      exclude: [...configDefaults.exclude, 'example/**/*'],
    },
    exclude: [...configDefaults.exclude, 'example/**/*'],
  },
});
