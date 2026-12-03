export interface SsrRenderOptions<InitialData = unknown> {
  useDevServer: boolean;
  /**
   * Render this once, as a text child in `<head>`. It is a random token for
   * this request, and the server swaps it for the head HTML (title, meta,
   * assets). `{{ ssr-* }}` text in the page is not filled in.
   */
  placeholders: string;
  /**
   * The CSP nonce. Add it to every inline `<script>` the app renders.
   */
  nonce: string;
  /**
   * The token for the `X-CSRF-Token` header. Empty with the `fetch-metadata`
   * CSRF strategy, which needs no token.
   */
  csrfToken: string;
  preamble: string;
  getInitialData: (req: Request) => Promise<InitialData>;
  publicUrl: URL;
}

export interface SsrRenderResult {
  html: string;
  context: any;
  /** HTTP status of the response. Defaults to 200. */
  status?: number;
}

export type EntryRenderFn = (
  req: Request,
  options: SsrRenderOptions,
) => Promise<SsrRenderResult>;
