import 'dotenv/config';

import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

failOnConsole();
extendMatchers(expect);
