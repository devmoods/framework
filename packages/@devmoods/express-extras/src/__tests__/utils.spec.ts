import { startTimer } from '@devmoods/observability';

import { envPort, readEnv } from '../utils.js';

test('startTimer', async () => {
  const timer = startTimer();
  let duration = timer.getDuration();
  expect(duration).toBeGreaterThan(0);

  await new Promise((resolve) => setTimeout(resolve, 500));

  duration = timer.getDuration();
  expect(duration + 0.001).toBeGreaterThan(0.5);
});

test('readEnv', () => {
  expect(readEnv('FOO')).toEqual(undefined);
  expect(readEnv('FOO', 'foo')).toEqual('foo');

  process.env.FOO = 'foo';
  expect(readEnv('FOO')).toEqual('foo');

  process.env.FOO = 'foo';
  expect(readEnv('FOO', 'bar')).toEqual('foo');

  process.env.USE_FOO = 'true';
  expect(readEnv.boolean('USE_FOO', false)).toEqual(true);

  process.env.USE_FOO = 'false';
  expect(readEnv.boolean('USE_FOO', true)).toEqual(false);

  process.env.FOO_LIMIT = '1';
  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(1);
});

test('envPort', () => {
  expect(envPort()).toEqual(3000);

  process.env.PORT = '4000';
  expect(envPort()).toEqual(4000);
});
