import {
  registerDefaultCommands,
  runManagementCommands,
} from '@devmoods/express-extras';

import { app } from './api/index.js';

registerDefaultCommands(app);
await runManagementCommands();
