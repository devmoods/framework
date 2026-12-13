/* c8 ignore start */
import { loadConfig } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

process.env.LOG_LEVEL ??= 'FATAL';
process.env.POSTGRES_PRINT_SQL ??= 'false';

loadConfig(config);
/* c8 ignore stop */
