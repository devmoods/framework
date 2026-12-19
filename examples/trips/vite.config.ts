import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { loadEnvFiles } from '@devmoods/config';
import {
  defineViteConfig,
  getAllowedHosts,
} from '@devmoods/express-extras/vite';
import { type Plugin, type UserConfig } from 'vite';

/**
 * Makes the service worker: `service-worker.js` with the list of the files
 * that the app needs offline.
 */
function serviceWorker(publicFiles: string[]): Plugin {
  return {
    name: 'service-worker',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const files = [
          '/index.html',
          ...publicFiles,
          ...Object.keys(bundle)
            .filter((file) => file.startsWith('assets/'))
            .map((file) => `/${file}`),
        ];
        // A new name when a file changes. The ones in assets/ have a hash of
        // their content in their name.
        const hash = createHash('sha256').update(files.join());
        for (const file of ['index.html', ...publicFiles]) {
          hash.update(
            readFileSync(file.startsWith('/') ? `public${file}` : file),
          );
        }
        const version = hash.digest('hex').slice(0, 12);
        const source = readFileSync('service-worker.js', 'utf-8')
          .replace("'__VERSION__'", JSON.stringify(version))
          .replace("['__FILES__']", JSON.stringify(files));
        this.emitFile({ type: 'asset', fileName: 'service-worker.js', source });
      },
    },
  };
}

// Vite does not put .env in process.env, and VITE_PORT and PORT are read
// from there
loadEnvFiles();

// Absolute URLs to the files, since all pages are the same file
const config: UserConfig = defineViteConfig({
  base: '/',
  allowedHosts: getAllowedHosts(),
});

export default {
  ...config,
  plugins: [
    ...(config.plugins ?? []),
    serviceWorker(['/manifest.webmanifest', '/icon.svg', '/icon-192.png']),
  ],
} satisfies UserConfig;
