/**
 * Like the global `fetch()`, but calls the app in this process. See
 * `SsrRenderOptions.fetch`.
 */
export type SsrFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * The client assets of the page, as URLs.
 */
export interface SsrAssets {
  /**
   * The client entry and other module scripts to run. Pass them as
   * `bootstrapModules` to `renderToReadableStream()`.
   */
  scripts: string[];
  /**
   * JS modules the client entry imports. Preload them with
   * `preloadModule()` from `react-dom`. Empty with the dev server.
   */
  modulePreloads: string[];
  /**
   * Stylesheets. Load them with `preinit(href, { as: 'style' })` from
   * `react-dom`, so they are in `<head>` before the page shows. With the dev
   * server, it is the CSS that the server modules import.
   */
  styles: string[];
}

export interface SsrRenderOptions<InitialData = unknown> {
  useDevServer: boolean;
  /**
   * Only for a `render()` that returns `{ html }`.
   *
   * Render this once, as a text child in `<head>`. It is a random token for
   * this request, and the server swaps it for the head HTML (title, meta,
   * assets). `{{ ssr-* }}` text in the page is not filled in.
   */
  placeholders: string;
  /**
   * The CSP nonce. Add it to every inline `<script>` the app renders, and
   * pass it to `renderToReadableStream()`.
   */
  nonce: string;
  /**
   * The token for the `X-CSRF-Token` header. Empty with the `fetch-metadata`
   * CSRF strategy, which needs no token.
   */
  csrfToken: string;
  /**
   * Only for a `render()` that returns `{ html }`. Otherwise import
   * `@vitejs/plugin-react/preamble` first in the client entry.
   */
  preamble: string;
  getInitialData: (req: Request) => Promise<InitialData>;
  publicUrl: URL;
  /** The client assets of the page. */
  assets: SsrAssets;
  /**
   * Calls the app in this process, with no HTTP request: use it in loaders
   * on the server in place of calls to the app's own API. A path is read
   * from the origin of the page.
   *
   * The call runs as the visitor of the page: it gets the request id and
   * the logged-in user of the page request, so auth does not run again.
   */
  fetch: SsrFetch;
}

/**
 * The page as a string, to fill in `options.placeholders`. Prefer to return a
 * `Response` from `render()`, with the page as a stream from
 * `renderToReadableStream()`.
 */
export interface SsrRenderResult {
  html: string;
  context: any;
  /** HTTP status of the response. Defaults to 200. */
  status?: number;
}

/**
 * Renders the page. Return a `Response`, with the whole document from
 * `renderToReadableStream()` as the body, and it is streamed to the browser.
 * A redirect can be returned or thrown as a `Response`.
 */
export type EntryRenderFn = (
  req: Request,
  options: SsrRenderOptions,
) => Promise<Response | SsrRenderResult>;
