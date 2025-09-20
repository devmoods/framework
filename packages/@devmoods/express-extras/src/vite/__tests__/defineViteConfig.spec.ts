import { defineViteConfig } from '../defineViteConfig.js';

test.each([true, false])('defineViteConfig', (ssr) => {
  expect(defineViteConfig({ ssr })).toBeDefined();
});

test.each([true, false])('defineViteConfig', (reactCompiler) => {
  expect(defineViteConfig({ reactCompiler })).toBeDefined();
});
