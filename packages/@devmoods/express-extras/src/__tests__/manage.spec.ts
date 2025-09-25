import { Command } from 'commander';
import express from 'express';

import {
  registerDefaultCommands,
  registerManagementCommand,
  runManagementCommands,
} from '../manage.js';
import { createRouter } from '../router.js';

test('registerDefaultCommands', () => {
  const program = new Command();
  registerDefaultCommands(null, program);

  expect(program.commands.map((c) => c.name())).toEqual([
    'migrate',
    'routes',
    'password-hash',
    'show-config',
    'generate-api',
    'generate-db',
  ]);
});

test('registerManagementCommand', () => {
  const program = new Command();

  registerManagementCommand((command) => {
    command('hello').action(() => {});
  }, program);

  expect(program.commands.length).toEqual(1);
});

test.each([true, false])('runManagementCommands: routes', async (withApp) => {
  const app = express();
  const router = createRouter();
  router.get('/hello', {}, async () => {
    return 200;
  });
  app.use(router.getRouter());

  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(withApp ? app : null, program);

  process.argv = ['node', 'manage', 'routes'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'routes', '--openapi'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'routes', '--json'];
  await runManagementCommands(program);
});

test('runManagementCommands: show-config', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'show-config'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'show-config', '--json'];
  await runManagementCommands(program);
});
