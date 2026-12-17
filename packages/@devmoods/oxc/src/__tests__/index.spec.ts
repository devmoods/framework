import { fileURLToPath } from 'node:url';

import { oxlintConfig } from '../index.js';
import { plugin } from '../plugin.js';

test('the lint config loads the devmoods plugin from next to it', () => {
  expect(oxlintConfig.jsPlugins).toContainEqual({
    name: 'devmoods',
    specifier: fileURLToPath(new URL('../plugin.js', import.meta.url)),
  });
  expect(plugin.meta.name).toBe('devmoods');
});

test('sql-raw-literal is on, no-config-at-import is not', () => {
  expect(oxlintConfig.rules?.['devmoods/sql-raw-literal']).toBe('error');
  expect(oxlintConfig.rules).not.toHaveProperty('devmoods/no-config-at-import');
});
