import 'dotenv/config';

import { app } from './app.js';
import {
  registerDefaultCommands,
  runManagementCommands,
} from '../../src/manage.js';

registerDefaultCommands(app);
await runManagementCommands();
