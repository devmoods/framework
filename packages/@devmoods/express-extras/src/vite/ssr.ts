import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { type Server } from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

// Must be `import type`: inline type specifiers leave `import {} from 'vite'`
// in the output, and then production needs vite installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type { Manifest, ServerOptions, ViteDevServer } from 'vite';

import { config } from '@devmoods/config';
import express, { type RequestHandler } from 'express';

import { type EntryRenderFn, type SsrRenderOptions } from './types.js';

import { type Middleware } from '../composeMiddleware.js';
import { generateCsrfToken, useCsrfOptions } from '../csrf.js';
import { importOptional } from '../importOptional.js';
import { getLogger } from '../logger.js';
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

  /**
   * The app's HTTP server. When given, the dev server runs HMR on it instead
   * of on a separate port, so HMR works behind a proxy (e.g. over https) and
   * several dev servers can run side by side.
   */
  server?: Server;

  /**
   * Whether the dev server should serve a browser: run HMR and pre-bundle
   * client dependencies.
   *
   * Defaults to `false` under Vitest, where several test workers each start a
   * dev server and would otherwise fight over the HMR port and race on the
   * dependency cache.
   */
  hmr?: boolean;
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
  server,
  hmr = !process.env.VITEST,
}: SsrMiddlewareOptions<InitialData> = {}): Promise<SsrMiddleware> {
  const resolve = (p: string) => path.resolve(root, p);

  let vite: ViteDevServer;
  let assetLinks: AssetLinks = { preload: '', css: '', js: '' };

  const middlewares: RequestHandler[] = [];
  let warnedMissingPlaceholders = false;

  if (useDevServer) {
    vite = await importOptional(
      'vite',
      () => import('vite'),
      'The Vite dev server (VITE_USE_DEV_SERVER)',
    ).then((mod) =>
      mod.createServer({
        root,
        server: {
          middlewareMode: true,
          ...(hmr
            ? websocketServerOptions(mod.version, server)
            : { hmr: false, ws: false }),
        },
        ...(!hmr && { optimizeDeps: { noDiscovery: true } }),
        appType: 'custom',
      }),
    );
    middlewares.push(vite.middlewares);
  } else {
    assetLinks = await getAssetLinks(
      resolve('dist/client/.vite/manifest.json'),
      'src/entry-client.tsx',
    );

    middlewares.push(express.static(resolve('dist/client'), { index: false }));
  }

  middlewares.push(
    route(async (req, res) => {
      try {
        const nonce = useCspNonce();
        // Stands in for the head HTML. It is random, so user text in the
        // page can't contain it, and only this spot gets filled in.
        const placeholdersToken = `ssr-placeholders-${randomBytes(16).toString('hex')}`;
        let render: EntryRenderFn;

        if (useDevServer) {
          render = (await vite.ssrLoadModule('/src/entry-server.tsx')).render;
        } else {
          render = (
            await import(
              pathToFileURL(resolve('dist/server/entry-server.js')).href
            )
          ).render;
        }

        const rendered = await render(createFetchRequest(req, res), {
          useDevServer,
          getInitialData: getInitialData || (async () => ({})),
          placeholders: placeholdersToken,
          nonce,
          preamble: `
            import RefreshRuntime from "/@react-refresh"
            RefreshRuntime.injectIntoGlobalHook(window)
            window.$RefreshReg$ = () => {}
            window.$RefreshSig$ = () => (type) => type
            window.__vite_plugin_react_preamble_installed__ = true
          `,
          publicUrl: new URL(config.PUBLIC_URL),
          // The cookie is httpOnly, so a visitor with an invalid one can't get
          // rid of it unless the page renders. The fetch-metadata strategy
          // needs no token, and no CSRF_SECRET.
          csrfToken:
            useCsrfOptions().strategy === 'fetch-metadata'
              ? ''
              : generateCsrfToken(req, res, { replaceInvalid: true }),
        } satisfies SsrRenderOptions);

        const context: Record<string, unknown> = Object.assign(
          {
            fouc: `
              <style id="fouc">body { visibility: hidden; opacity: 0.0 }</style>
              <script nonce="${nonce}">
                setTimeout(() => { document.getElementById('fouc')?.remove(); }, 2000);
              </script>
            `,
          },
          rendered.context,
          assetLinks,
        );
        const head = HEAD_PARTS.map((name) => String(context[name] ?? '')).join(
          '\n',
        );
        if (
          !warnedMissingPlaceholders &&
          !rendered.html.includes(placeholdersToken)
        ) {
          warnedMissingPlaceholders = true;
          getLogger().warn(
            'SSR: render() did not render options.placeholders, so the page has no head HTML (CSS, JS). Render {options.placeholders} in <head>. {{ ssr-* }} placeholders written by hand are not filled in.',
          );
        }
        // A function, so `$` in the head HTML is not read as a pattern.
        const html = `<!DOCTYPE html>\n${rendered.html.replaceAll(
          placeholdersToken,
          () => head,
        )}`;
        return [rendered.status ?? 200, html, { 'Content-type': 'text/html' }];
      } catch (error) {
        /* v8 ignore next -- @preserve */
        if (
          error instanceof Response &&
          error.status >= 300 &&
          error.status <= 399
        ) {
          for (const cookie of error.headers.getSetCookie()) {
            res.append('Set-Cookie', cookie);
          }
          const location = error.headers.get('Location');
          // Express does not take an empty url, so send just the status.
          return location ? res.redirect(error.status, location) : error.status;
        }

        /* v8 ignore next -- @preserve */
        if (useDevServer) {
          vite.ssrFixStacktrace(error as Error);
        }

        /* v8 ignore next -- @preserve */
        throw error;
      }
    }) as RequestHandler,
  );

  return composeMiddleware(middlewares as unknown as Middleware<any, any>[]);
}

/**
 * The parts of the head HTML, in order, that replace `options.placeholders`.
 */
const HEAD_PARTS = [
  'title',
  'meta',
  'link',
  'script',
  'fouc',
  'preload',
  'js',
  'css',
];

/**
 * Runs the HMR websocket on the given server. Vite 8 moved the option from
 * `server.hmr.server` to `server.ws.server`.
 */
function websocketServerOptions(
  viteVersion: string,
  server: Server | undefined,
): ServerOptions {
  if (!server) {
    return {};
  }

  return Number.parseInt(viteVersion, 10) >= 8
    ? { ws: { server } }
    : { hmr: { server } };
}

/**
 * @deprecated `createSsrMiddleware` no longer uses this. Do not run it over a
 * whole page: it also fills in `{{ ... }}` in user text. Render
 * `options.placeholders` in `<head>` instead.
 */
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

  /* v8 ignore next -- @preserve */
  if (!manifest[input]) {
    throw Error('Entry not found in the manifest.json file');
  }

  const chunk = manifest[input];

  // Collect all transitively imported chunk keys so we can gather their CSS too
  const visited = new Set<string>();
  const collectImports = (key: string) => {
    /* c8 ignore start */
    if (visited.has(key)) {
      return;
    }
    /* c8 ignore end */
    visited.add(key);
    const manifestValue = manifest[key];

    if (!manifestValue) {
      return;
    }

    for (const importKey of manifestValue.imports ?? []) {
      collectImports(importKey);
    }
  };
  collectImports(input);

  const allCss = new Set<string>();
  for (const key of visited) {
    for (const href of manifest[key]?.css ?? []) {
      allCss.add(href);
    }
  }

  const cssHtml = [...allCss]
    .map((href) => `<link rel="stylesheet" href="${publicPath}${href}" />`)
    .join(' ');

  const preloadHtml = [...visited]
    .map((key) => {
      /* v8 ignore next -- @preserve */
      if (!manifest[key]?.file) {
        return '';
      }
      return `<link rel="modulepreload" href="${publicPath}${manifest[key].file}" />`;
    })
    .join(' ');

  return {
    preload: preloadHtml,
    css: cssHtml,
    js: `<script type="module" src="${publicPath}${chunk.file}"></script>`,
  };
}
