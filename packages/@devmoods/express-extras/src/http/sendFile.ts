import { type IncomingMessage, type ServerResponse } from 'node:http';

import send, { type SendOptions } from 'send';

export type SendFileOptions = SendOptions;

/**
 * Stream a file to `res` with ETag, Last-Modified, Range, and path-traversal
 * protection via `send`. Rejects on errors (e.g. ENOENT, invalid path) so
 * callers can let `route()` / `errorHandler()` handle them.
 */
export function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  options?: SendFileOptions,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stream = send(req, filePath, options);

    const cleanup = () => {
      stream.off('error', onError);
      res.off('finish', onDone);
      res.off('close', onDone);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onDone = () => {
      cleanup();
      resolve();
    };

    stream.once('error', onError);
    res.once('finish', onDone);
    res.once('close', onDone);
    stream.pipe(res);
  });
}
