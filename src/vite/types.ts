import { type Request, type Response } from 'express';

export interface SsrRenderOptions {
  useDevServer: boolean;
  placeholders: string;
  nonce: string;
  preamble: string;
  getInitialData: (req: string) => Promise<unknown>;
  publicUrl: string;
}

export type EntryRenderFn = (
  req: Request,
  res: Response,
  options: SsrRenderOptions,
) => Promise<{ html: string; context: any }>;
