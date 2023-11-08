import { parseExpressApp } from 'express-route-parser';

import { app } from './app.js';
import {
  registerManagementCommand,
  runManagementCommands,
} from '../src/manage.js';

registerManagementCommand((command) =>
  command('routes').action(async () => {
    const routes = parseExpressApp(app);
    for (const route of routes) {
      console.log(`${route.method.toUpperCase().padStart(6)} ${route.path}`);
    }
  }),
);

await runManagementCommands();
