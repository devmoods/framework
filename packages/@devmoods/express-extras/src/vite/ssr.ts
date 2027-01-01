import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { type Server } from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

// Must be `import type`: inline type specifiers leave `import {} from 'vite'`
// in the output, and then production needs vite installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type {
  EnvironmentModuleNode,
  Manifest,
  ServerOptions,
  ViteDevServer,
} from 'vite';

import { config } from '@devmoods/config';

import {
  type EntryRenderFn,
  type SsrAssets,
  type SsrFetch,
  type SsrRenderOptions,
} from './types.js';

import { type AppFetch, createAppFetch } from '../appFetch.js';
import { type Middleware } from '../composeMiddleware.js';
import { generateCsrfToken } from '../csrf.js';
import { type Application, type RequestHandler } from '../http/types.js';
import { importOptional } from '../importOptional.js';
import { getLogger } from '../logger.js';
import {
  composeMiddleware,
  route,
  staticMiddleware,
  useCspNonce,
} from '../middleware.js';
import { createFetchRequest, sendFetchResponse } from '../webapi.js';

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

export interface SsrMiddleware extends RequestHandler {
  /**
   * Starts the Vite dev server (in dev), or reads the client manifest and
   * imports `dist/server/entry-server.js` (in production). If that import
   * fails, it is logged, and each page tries again. Safe to call more than
   * once; concurrent calls share the same initialization. Also runs on the
   * first request if `start()` was not called.
   */
  start(): Promise<void>;

  /**
   * Closes the Vite dev server if it was started, and resets the middleware so
   * a later `start()` or request initializes it again.
   */
  stop(): Promise<void>;
}

/**
 * Returns a middleware for setting up SSR using Vite middleware mode.
 *
 * Creation is synchronous and does no I/O, so the middleware can be mounted at
 * module level without starting Vite or reading the build manifest during
 * management commands. Call `start()` (for example as a resource of
 * `impress()`) to initialize before listening, or let the first request do it.
 *
 * See more: https://vite.dev/guide/ssr
 */
export function createSsrMiddleware<InitialData = unknown>({
  root = process.cwd(),
  getInitialData,
  useDevServer,
  server,
  hmr = !process.env.VITEST,
}: SsrMiddlewareOptions<InitialData> = {}): SsrMiddleware {
  const resolve = (p: string) => path.resolve(root, p);

  let vite: ViteDevServer | undefined;
  let handler: RequestHandler | undefined;
  let starting: Promise<RequestHandler> | undefined;
  let generation = 0;

  async function buildHandler(myGen: number): Promise<RequestHandler> {
    const dev = useDevServer ?? config.VITE_USE_DEV_SERVER;
    let devServer: ViteDevServer | undefined;
    let entry: { file: string; module: { render: EntryRenderFn } } | undefined;

    /** The built `entry-server.js`, imported once. */
    const loadEntry = async () => {
      // A relative root can resolve to a different file after chdir().
      const file = resolve('dist/server/entry-server.js');
      if (entry?.file !== file) {
        entry = { file, module: await import(pathToFileURL(file).href) };
      }
      return entry.module;
    };

    let assetLinks: AssetLinks = {
      preload: '',
      css: '',
      js: '',
      assets: { scripts: [], modulePreloads: [], styles: [] },
    };

    const middlewares: RequestHandler[] = [];
    let warnedMissingPlaceholders = false;

    if (dev) {
      const created = await importOptional(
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
      if (generation !== myGen) {
        await created.close();
        throw new Error('SSR middleware was stopped during startup');
      }
      devServer = created;
      vite = created;
      middlewares.push(created.middlewares);
    } else {
      const clientDir = resolve('dist/client');
      const manifest = await readManifest(
        path.join(clientDir, '.vite/manifest.json'),
      );
      assetLinks = getAssetLinks(manifest, 'src/entry-client.tsx');
      if (generation !== myGen) {
        throw new Error('SSR middleware was stopped during startup');
      }

      // Here, and not on the first page: the import takes a while and blocks
      // the other requests too.
      try {
        await loadEntry();
      } catch (error) {
        // The rest of the app can still work, and each page tries again.
        getLogger().error(
          error as Error,
          'SSR: could not load dist/server/entry-server.js at start',
        );
      }

      if (generation !== myGen) {
        throw new Error('SSR middleware was stopped during startup');
      }

      middlewares.push(serveClientFiles(clientDir, manifest));
    }

    middlewares.push(
      route(async (req, res) => {
        try {
          const nonce = useCspNonce();
          // Stands in for the head HTML. It is random, so user text in the
          // page can't contain it, and only this spot gets filled in.
          const placeholdersToken = `ssr-placeholders-${randomBytes(16).toString('hex')}`;
          let render: EntryRenderFn;

          if (dev) {
            render = (await devServer!.ssrLoadModule(DEV_SERVER_ENTRY)).render;
          } else {
            // Read here, as the render export is live.
            render = (await loadEntry()).render;
          }

          const request = createFetchRequest(req, res);
          const rendered = await render(request, {
            useDevServer: dev,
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
            // rid of it unless the page renders. Empty with the fetch-metadata
            // strategy.
            csrfToken: generateCsrfToken(req, res, { replaceInvalid: true }),
            assets: dev
              ? {
                  scripts: [DEV_CLIENT_ENTRY],
                  modulePreloads: [],
                  styles: await getDevStyles(devServer!, DEV_SERVER_ENTRY),
                }
              : assetLinks.assets,
            fetch: createSsrFetch(getAppFetch(req.app), request.url),
          } satisfies SsrRenderOptions);

          if (rendered instanceof Response) {
            await sendFetchResponse(res, rendered);
            return;
          }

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
          const head = HEAD_PARTS.map((name) =>
            String(context[name] ?? ''),
          ).join('\n');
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
          return [
            rendered.status ?? 200,
            html,
            { 'Content-type': 'text/html' },
          ];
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
            return location
              ? res.redirect(error.status, location)
              : error.status;
          }

          /* v8 ignore next -- @preserve */
          if (dev) {
            devServer!.ssrFixStacktrace(error as Error);
          }

          /* v8 ignore next -- @preserve */
          throw error;
        }
      }) as RequestHandler,
    );

    return composeMiddleware(middlewares as unknown as Middleware<any, any>[]);
  }

  function init(): Promise<RequestHandler> {
    if (handler) {
      return Promise.resolve(handler);
    }
    if (!starting) {
      const myGen = generation;
      const promise = buildHandler(myGen).then(
        (built) => {
          /* v8 ignore next -- @preserve: stop() during buildHandler rejects before this */
          if (generation === myGen) {
            handler = built;
          }
          return built;
        },
        (error) => {
          if (starting === promise) {
            starting = undefined;
          }
          throw error;
        },
      );
      starting = promise;
    }
    return starting;
  }

  const middleware: SsrMiddleware = Object.assign(
    ((req, res, next) => {
      if (handler) {
        return handler(req, res, next);
      }
      return init().then(
        (ready) => ready(req, res, next),
        (error) => next(error),
      );
    }) as RequestHandler,
    {
      async start() {
        await init();
      },
      async stop() {
        generation++;
        const pending = starting;
        const currentVite = vite;
        starting = undefined;
        handler = undefined;
        vite = undefined;
        if (pending) {
          await pending.catch(() => {});
        }
        await currentVite?.close();
      },
    },
  );

  return middleware;
}

const DEV_SERVER_ENTRY = '/src/entry-server.tsx';
// Like Vite's list of CSS languages. In the SSR module graph they are `js`.
const CSS_FILE = /\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/;
const DEV_CLIENT_ENTRY = '/src/entry-client.tsx';

const appFetches = new WeakMap<Application, AppFetch>();

/** One `createAppFetch()` for each app. */
function getAppFetch(app: Application) {
  let appFetch = appFetches.get(app);
  if (!appFetch) {
    appFetch = createAppFetch(app);
    appFetches.set(app, appFetch);
  }
  return appFetch;
}

/** Reads a path from the origin of the page. */
function createSsrFetch(appFetch: AppFetch, pageUrl: string): SsrFetch {
  return (input, init) =>
    appFetch(typeof input === 'string' ? new URL(input, pageUrl) : input, init);
}

/**
 * The CSS that the server modules import, from the module graph of the dev
 * server. The client adds it with JS, so without it the page shows with no
 * styles until the JS runs.
 */
async function getDevStyles(vite: ViteDevServer, entry: string) {
  const { moduleGraph } = vite.environments.ssr;
  const styles = new Set<string>();
  const visited = new Set<EnvironmentModuleNode>();
  const visit = (module: EnvironmentModuleNode) => {
    if (visited.has(module)) {
      return;
    }
    visited.add(module);
    // `?inline`, `?url` and such are not stylesheets.
    if (CSS_FILE.test(module.url)) {
      styles.add(module.url);
    }
    for (const imported of module.importedModules) {
      visit(imported);
    }
  };
  const root = await moduleGraph.getModuleByUrl(entry);
  /* v8 ignore next -- @preserve: loaded just before */
  if (root) {
    visit(root);
  }
  return [...styles];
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

async function readManifest(manifestPath: string): Promise<Manifest> {
  return JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
}

/**
 * The end of a file name with the default hash of Vite, `-[hash]`: 8
 * characters. It must have an upper case letter, a digit or `_`, so
 * `app-settings.js` has no hash.
 *
 * Keep `HASHED_FILE`, `setHeaders` and the error reset in sync with
 * `serveClientFiles()` in `packages/@devmoods/postgres-admin/src/api/static.ts`.
 */
const HASHED_FILE = /-(?=[\w-]*[A-Z\d_])[\w-]{8}\.\w+$/;

/**
 * Serves the built client. Browsers can keep the files with a hash in the
 * name, so a page load does not ask for them again. The name changes when the
 * content does.
 *
 * Only for files in the manifest: a file from `public/` can have a name that
 * looks the same, and it keeps its name when it changes.
 */
function serveClientFiles(
  clientDir: string,
  manifest: Manifest,
): RequestHandler {
  const files = Object.values(manifest).flatMap((chunk) => [
    chunk.file,
    ...(chunk.css ?? []),
    ...(chunk.assets ?? []),
  ]);
  const hashedFiles = new Set(
    files
      .filter((file) => HASHED_FILE.test(file))
      .map((file) => path.join(clientDir, file)),
  );

  const serveFile = staticMiddleware(clientDir, {
    index: false,
    setHeaders(res, file) {
      if (
        hashedFiles.has(file) &&
        !res.hasHeader('Cache-Control') &&
        // A proxy that caches the file must not give the cookie to others
        !res.hasHeader('Set-Cookie')
      ) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });

  return (req, res, next) => {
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
}

type AssetLinks = ReturnType<typeof getAssetLinks>;

function getAssetLinks(manifest: Manifest, input: string, publicPath = '/') {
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

  const preloads = [...visited].flatMap((key) => {
    const file = manifest[key]?.file;
    /* v8 ignore next -- @preserve */
    return file ? [`${publicPath}${file}`] : [];
  });

  const preloadHtml = preloads
    .map((href) => `<link rel="modulepreload" href="${href}" />`)
    .join(' ');

  const assets: SsrAssets = {
    scripts: [`${publicPath}${chunk.file}`],
    modulePreloads: preloads,
    styles: [...allCss].map((href) => `${publicPath}${href}`),
  };

  return {
    preload: preloadHtml,
    css: cssHtml,
    js: `<script type="module" src="${publicPath}${chunk.file}"></script>`,
    assets,
  };
}
