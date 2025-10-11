import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { config } from '@devmoods/config';
import express, { type RequestHandler } from 'express';
import { createServer as createViteServer, type Manifest } from 'vite';

import { type Middleware } from '../composeMiddleware.js';
import { type EntryRenderFn, type SsrRenderOptions } from './types.js';
import { generateCsrfToken } from '../csrf.js';
import { composeMiddleware, route, useCspNonce } from '../middleware.js';
import { createFetchRequest } from '../webapi.js';

export interface SsrMiddlewareOptions<InitialData = unknown> {
  /**
   * Root directory where Vite will look up files.
   */
  root?: string;

  /**
   * Function to get the server side data for the request.
   */
  getInitialData?: (req: Request) => Promise<InitialData>;

  /**
   * Whether or not to use the dev server.
   *
   * Uses `config.VITE_USE_DEV_SERVER` if not provided.
   */
  useDevServer?: boolean;
}

export interface SsrMiddleware extends RequestHandler {}

/**
 * Returns a middleware for setting up SSR using Vite middleware mode.
 *
 * See more: https://vite.dev/guide/ssr
 */
export async function createSsrMiddleware<InitialData = unknown>({
  root = process.cwd(),
  getInitialData,
  useDevServer = config.VITE_USE_DEV_SERVER,
}: SsrMiddlewareOptions<InitialData> = {}): Promise<SsrMiddleware> {
  const resolve = (p: string) => path.resolve(root, p);

  let vite: Awaited<ReturnType<typeof createViteServer>>;

  const middlewares: RequestHandler[] = [];

  if (useDevServer) {
    vite = await createViteServer({
      root,
      server: { middlewareMode: true },
      appType: 'custom',
    });

    middlewares.push(vite.middlewares);
  } else {
    middlewares.push(express.static(resolve('dist/client'), { index: false }));
  }

  middlewares.push(
    route(async (req, res) => {
      try {
        let render: EntryRenderFn;
        if (useDevServer) {
          render = (await vite.ssrLoadModule('/src/entry-server.tsx')).render;
        } else {
          const result = await import(
            path.join(root, 'dist/server/entry-server.js')
          );
          render = result.render;
        }

        const nonce = useCspNonce();

        const rendered = await render(createFetchRequest(req), {
          useDevServer,
          getInitialData: getInitialData || (async () => ({})),
          placeholders: `
            {{ ssr-title }}
            {{ ssr-meta }}
            {{ ssr-fouc }}
            {{ ssr-preload }}
            {{ ssr-js }}
            {{ ssr-css }}
          `,
          nonce,
          preamble: `
            import RefreshRuntime from "/@react-refresh"
            RefreshRuntime.injectIntoGlobalHook(window)
            window.$RefreshReg$ = () => {}
            window.$RefreshSig$ = () => (type) => type
            window.__vite_plugin_react_preamble_installed__ = true
          `,
          publicUrl: new URL(config.PUBLIC_URL),
          csrfToken: generateCsrfToken(req, res),
        } satisfies SsrRenderOptions);

        const readManifest = async (): Promise<AssetLinks> => {
          if (useDevServer) {
            return { preload: '', css: '', js: '' };
          }

          const manifestPath = path.resolve(
            root,
            'dist/client/.vite/manifest.json',
          );
          return getAssetLinks(manifestPath, 'src/entry-client.tsx');
        };

        let html = rendered.html;
        const context = Object.assign(
          {
            fouc: `
              <style id="fouc">body { visibility: hidden; opacity: 0.0 }</style>
              <script nonce="${nonce}">
                setTimeout(() => { document.getElementById('fouc').remove(); }, 2000);
              </script>
            `,
          },
          rendered.context,
          await readManifest(),
        );
        const ssrPlaceholders = Object.fromEntries(
          Object.entries(context).map(([k, v]) => [`ssr-${k}`, v!.toString()]),
        );

        // Add nonce to all bare script tags
        html = html.replace(/<script>/g, `<script nonce="${nonce}">`);
        html = replaceSsrPlaceholders(html, ssrPlaceholders);
        html = `<!DOCTYPE html>\n${html}`;
        return [200, html, { 'Content-type': 'text/html' }];
      } catch (error) {
        if (
          error instanceof Response &&
          error.status >= 300 &&
          error.status <= 399
        ) {
          return res.redirect(
            error.status,
            error.headers.get('Location') || '',
          );
          /* c8 ignore next 9 */
        }

        if (useDevServer) {
          vite.ssrFixStacktrace(error as Error);
        }

        throw error;
      }
    }),
  );

  return composeMiddleware(middlewares as unknown as Middleware<any, any>[]);
}

export function replaceSsrPlaceholders(
  template: string,
  values: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (match, variableName) => {
    if (Object.prototype.hasOwnProperty.call(values, variableName)) {
      const value = values[variableName];
      if (value == null) {
        return '';
      }
      return String(value);
    }
    return match;
  });
}

type AssetLinks = Awaited<ReturnType<typeof getAssetLinks>>;

async function getAssetLinks(
  manifestPath: string,
  input: string,
  publicPath = '/',
) {
  const manifest = JSON.parse(
    await fs.readFile(manifestPath, 'utf-8'),
  ) as Manifest;

  /* c8 ignore next 3 */
  if (!manifest[input]) {
    throw Error('Entry not found in the manifest.json file');
  }

  const chunk = manifest[input];

  /* c8 ignore next 3 */
  const cssHtml = (chunk.css || [])
    .map((href) => `<link rel="stylesheet" href="${publicPath}${href}" />`)
    .join(' ');

  // Generate HTML for preload links
  const preloadList = [input];

  /* c8 ignore next 3 */
  if (Array.isArray(chunk.imports)) {
    preloadList.push(...chunk.imports);
  }

  const preloadHtml = preloadList
    .map((pre) => {
      /* c8 ignore next 3 */
      if (!manifest[pre]?.file) {
        return '';
      }
      return `<link rel="modulepreload" href="${publicPath}${manifest[pre].file}" />`;
    })
    .join(' ');

  return {
    preload: preloadHtml,
    css: cssHtml,
    js: `<script type="module" src="${publicPath}${chunk.file}"></script>`,
  };
}
