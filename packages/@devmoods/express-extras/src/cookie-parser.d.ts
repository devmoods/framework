// Our own types for cookie-parser. @types/cookie-parser needs @types/express,
// and this package does not use Express.
declare module 'cookie-parser' {
  import { type IncomingMessage, type ServerResponse } from 'node:http';

  // Only what we use: no secret, so no signed cookies.
  export default function cookieParser(): (
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: Error | null) => void,
  ) => void;
}
