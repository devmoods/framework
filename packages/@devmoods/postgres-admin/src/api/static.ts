import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  type RequestHandler,
  staticMiddleware,
} from '@devmoods/express-extras';

interface ManifestChunk {
  file: string;
  css?: string[];
  assets?: string[];
}

/**
 * The end of a file name with the default hash of Vite, `-[hash]`: 8
 * characters. It must have an upper case letter, a digit or `_`, so
 * `app-settings.js` has no hash.
 *
 * Keep `HASHED_FILE`, `setHeaders` and the error reset in sync with
 * `serveClientFiles()` in `packages/@devmoods/express-extras/src/vite/ssr.ts`.
 */
const HASHED_FILE = /-(?=[\w-]*[A-Z\d_])[\w-]{8}\.\w+$/;

async function readHashedFiles(clientDir: string): Promise<Set<string>> {
  let raw: string;

  try {
    raw = await fs.readFile(
      path.join(clientDir, '.vite/manifest.json'),
      'utf-8',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Set();
    }
    throw error;
  }

  const manifest = JSON.parse(raw) as Record<string, ManifestChunk>;
  const files = Object.values(manifest).flatMap((chunk) => [
    chunk.file,
    ...(chunk.css ?? []),
    ...(chunk.assets ?? []),
  ]);

  return new Set(
    files
      .filter((file) => HASHED_FILE.test(file))
      .map((file) => path.join(clientDir, file)),
  );
}

/**
 * Serves the built admin client. Browsers can keep files with a Vite hash in
 * the name, so a page load does not ask for them again. The name changes when
 * the content does.
 *
 * Only for files in the Vite manifest: unhashed files and files not in the
 * manifest get `public, max-age=0`.
 */
export function serveClientFiles(clientDir: string): RequestHandler {
  let hashedFiles: Set<string> | undefined;
  let loading: Promise<Set<string>> | undefined;

  function loadHashedFiles(): Promise<Set<string>> {
    if (!loading) {
      loading = readHashedFiles(clientDir).then(
        (files) => {
          hashedFiles = files;
          return files;
        },
        (error) => {
          loading = undefined;
          throw error;
        },
      );
    }

    return loading;
  }

  const serveFile = staticMiddleware(clientDir, {
    index: false,
    setHeaders(res, file) {
      if (
        hashedFiles!.has(file) &&
        !res.hasHeader('Cache-Control') &&
        // A proxy that caches the file must not give the cookie to others
        !res.hasHeader('Set-Cookie')
      ) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });

  const handle: RequestHandler = (req, res, next) => {
    const isSetByApp = res.hasHeader('Cache-Control');

    serveFile(req, res, (error?: unknown) => {
      // The headers of the file are already set when `If-Match` or `Range`
      // fails, or the file can not be read. The error must not be kept.
      if (error && !isSetByApp && !res.headersSent) {
        res.setHeader('Cache-Control', 'public, max-age=0');
      }
      next(error);
    });
  };

  return (req, res, next) => {
    if (hashedFiles) {
      return handle(req, res, next);
    }

    return loadHashedFiles().then(
      () => handle(req, res, next),
      (error) => next(error),
    );
  };
}
