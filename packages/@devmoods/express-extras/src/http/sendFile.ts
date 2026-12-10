import { type IncomingMessage, type ServerResponse } from 'node:http';
import * as path from 'node:path';

import send, { type SendOptions } from 'send';

export type SendFileOptions = SendOptions;

function encodeFilePath(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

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
  if (!options?.root && !path.isAbsolute(filePath)) {
    return Promise.reject(
      new TypeError('path must be absolute or specify root to sendFile'),
    );
  }

  return new Promise<void>((resolve, reject) => {
    const stream = send(req, encodeFilePath(filePath), options);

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
