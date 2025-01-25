export interface SsrRenderOptions<InitialData = unknown> {
  useDevServer: boolean;
  placeholders: string;
  nonce: string;
  csrfToken: string;
  preamble: string;
  getInitialData: (req: Request) => Promise<InitialData>;
  publicUrl: URL;
}

export type EntryRenderFn = (
  req: Request,
  options: SsrRenderOptions,
) => Promise<{ html: string; context: any }>;
