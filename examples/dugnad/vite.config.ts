// Vite does not put .env in process.env, and VITE_PORT and PORT are read
// from there
import 'dotenv/config';
import { defineViteConfig } from '@devmoods/express-extras/vite';
import { fate } from 'react-fate/vite';
import { type UserConfig } from 'vite';

// Absolute URLs to the files, since all pages are the same file
const config: UserConfig = defineViteConfig({ base: '/' });

export default {
  ...config,
  plugins: [
    ...(config.plugins ?? []),
    // Reads the server module and makes the typed client in .fate/
    fate({ module: './src/fate/server.ts', transport: 'native' }),
  ],
} satisfies UserConfig;
