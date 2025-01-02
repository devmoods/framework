import {
  registerDefaultCommands,
  runManagementCommands,
} from '@devmoods/express-extras';

import { app } from './app.js';

registerDefaultCommands(app);
await runManagementCommands();
