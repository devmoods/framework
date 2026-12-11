// Our own types for cookie-parser. @types/cookie-parser needs @types/express,
// and this package does not use Express.
declare module 'cookie-parser' {
  import { type IncomingMessage, type ServerResponse } from 'node:http';

  export default function cookieParser(
    secret?: string | string[],
    options?: { decode?(value: string): string },
  ): (
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: Error | null) => void,
  ) => void;
}
