export interface SsrRenderOptions<InitialData = unknown> {
  useDevServer: boolean;
  placeholders: string;
  nonce: string;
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
