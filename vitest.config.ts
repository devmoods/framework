import { defineConfig, configDefaults } from 'vitest/config';
// eslint-disable-next-line import/no-default-export
export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests'],
    globals: true,
    coverage: {
      thresholds: { 100: true },
      exclude: [...configDefaults.exclude, 'example/*'],
    },
  },
});
