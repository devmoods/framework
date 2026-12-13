import { existsSync } from 'node:fs';

// Puts the variables from the env file in process.env. Tests read .env.test,
// and it must be there. Other times .env is optional: in production the
// variables come from the environment. Variables that are set already win.
if (process.env.VITEST) {
  process.loadEnvFile('.env.test');
} else if (existsSync('.env')) {
  process.loadEnvFile('.env');
}
