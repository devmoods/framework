import { config } from '../config.js';

test('config', () => {
  expect(config.value).toBe(config.value);
});

test('config.extend', () => {
  const appConfig = config.extend({
    FOO: 'BAR',
  });

  expect(appConfig.value.PORT).toEqual(0);
  expect(appConfig.value.FOO).toBe('BAR');
});
