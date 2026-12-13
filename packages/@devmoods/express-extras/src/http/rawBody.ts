import { type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * The bytes the body parsers read, so `createFetchRequest()` can give a
 * `Request` the body after a parser has read the stream. A `WeakMap`, so the
 * bytes go away with the request.
 */
const rawBodies = new WeakMap<IncomingMessage, Buffer>();

export function getRawBody(req: IncomingMessage): Buffer | undefined {
  return rawBodies.get(req);
}

type Verify = (
  req: IncomingMessage,
  res: ServerResponse,
  buf: Buffer,
  encoding: string,
) => void;

/**
 * A body-parser `verify` option that keeps the bytes it reads (after
 * `Content-Encoding` is undone), and then runs `verify` if given.
 */
export function keepRawBody(verify?: Verify): Verify {
  return (req, res, buf, encoding) => {
    rawBodies.set(req, buf);
    verify?.(req, res, buf, encoding);
  };
}
