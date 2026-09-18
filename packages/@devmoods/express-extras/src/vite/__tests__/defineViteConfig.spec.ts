import { defineViteConfig } from '../defineViteConfig.js';

test.each([true, false])('defineViteConfig', (ssr) => {
  expect(defineViteConfig({ ssr })).toBeDefined();
});
