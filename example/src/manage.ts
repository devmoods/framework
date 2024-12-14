import { app } from './app.js';
import {
  registerDefaultCommands,
  runManagementCommands,
} from '../../dist/manage.js';

registerDefaultCommands(app);
await runManagementCommands();
