import { loadEnvFiles } from '@devmoods/config';
import {
  defineViteConfig,
  getAllowedHosts,
} from '@devmoods/express-extras/vite';
import { fate } from 'react-fate/vite';
import { type UserConfig } from 'vite';

// Vite does not put .env in process.env, and VITE_PORT and PORT are read
// from there
loadEnvFiles();

// The fate plugin imports the server, and createEmail() needs a sender. The
// build does not send email, so it builds without a .env too.
process.env.EMAIL_SENDER_NAME ??= 'Dugnad';
process.env.EMAIL_SENDER_ADDRESS ??= 'dugnad@example.com';

// Absolute URLs to the files, since all pages are the same file
const config: UserConfig = defineViteConfig({
  base: '/',
  allowedHosts: getAllowedHosts(),
});

export default {
  ...config,
  plugins: [
    ...(config.plugins ?? []),
    // Reads the server module and makes the typed client in .fate/
    fate({ module: './src/fate/server.ts', transport: 'native' }),
  ],
} satisfies UserConfig;
