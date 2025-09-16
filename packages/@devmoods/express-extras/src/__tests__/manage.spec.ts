import {
  registerDefaultCommands,
  registerManagementCommand,
} from '../manage.js';

test('registerDefaultCommands', () => {
  registerDefaultCommands(null);
});

test('registerManagementCommand', () => {
  registerManagementCommand((command) => {
    command('hello').action(() => {});
  });
});
