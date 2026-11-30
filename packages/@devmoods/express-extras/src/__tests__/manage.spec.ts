import { Command } from 'commander';
import express from 'express';

import {
  registerDefaultCommands,
  registerManagementCommand,
  runManagementCommands,
} from '../manage.js';
import { postgresJobsMigrationSql } from '../postgres-jobs.js';
import { createRouter, mount } from '../router.js';

vi.mock('@devmoods/postgres', async () => {
  const actual = await vi.importActual('@devmoods/postgres');
  return {
    ...actual,
    generateDatabaseTypes: vi.fn(async () => {
      // Mock the file generation - returns successfully without writing files
      return;
    }),
  };
});

vi.mock('@hey-api/openapi-ts', () => {
  return {
    createClient: vi.fn(async () => {
      // Mock the API client generation - returns successfully without writing files
      return;
    }),
  };
});

vi.mock('node:readline', () => {
  return {
    createInterface: vi.fn(() => ({
      question: vi.fn((question, callback) => {
        // Simulate user typing 'testpassword123'
        callback('testpassword123');
      }),
      close: vi.fn(),
    })),
  };
});

test('registerDefaultCommands', () => {
  const program = new Command();
  registerDefaultCommands(null, program);

  expect(program.commands.map((c) => c.name())).toEqual([
    'migrate',
    'routes',
    'password-hash',
    'show-config',
    'generate-api',
    'jobs-migration',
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
  mount(app, '/', router);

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

test('runManagementCommands: generate-db', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'generate-db'];
  await runManagementCommands(program);
});

test('runManagementCommands: generate-api', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'generate-api'];
  await runManagementCommands(program);
});

test('runManagementCommands: password-hash', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'password-hash'];
  await runManagementCommands(program);
});

test('runManagementCommands: jobs-migration', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  process.argv = ['node', 'manage', 'jobs-migration'];
  await runManagementCommands(program);
  process.argv = ['node', 'manage', 'jobs-migration', '--table', 'my_jobs'];
  await runManagementCommands(program);

  expect(write.mock.calls.map(([text]) => text)).toEqual([
    postgresJobsMigrationSql(),
    postgresJobsMigrationSql({ table: 'my_jobs' }),
  ]);
});
