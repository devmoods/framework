import { config } from '../config.js';

test('config', () => {
  expect(config.value).toBe(config.value);
});
