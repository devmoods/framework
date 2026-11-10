import { defineViteConfig } from '../defineViteConfig.js';

test.each([true, false])('defineViteConfig', (ssr) => {
  expect(defineViteConfig({ ssr })).toBeDefined();
});

test('defineViteConfig loads sonda only when analyzing', async () => {
  expect(defineViteConfig({}).plugins).toContain(false);

  const plugins = await Promise.all(
    defineViteConfig({ analyze: true }).plugins ?? [],
  );
  expect(plugins.flat()).toContainEqual(
    expect.objectContaining({ name: 'sonda/vite' }),
  );
});
