import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type ReadableStream as NodeReadableStream } from 'node:stream/web';

import {
  createFetchRequest,
  createRouter,
  type Request,
  type Response,
} from '@devmoods/express-extras';

import { fate } from '../fate/server.js';

function toFetchRequest(req: Request, res: Response) {
  if (!req.readableDidRead || req.method === 'GET' || req.method === 'HEAD') {
    return createFetchRequest(req, res);
  }

  // fate reads UTF-8 even when before() parsed JSON in another charset.
  return createFetchRequest(req, res, {
    bodyAfterParsing: JSON.stringify(req.body ?? null),
  });
}

async function sendFetchResponse(res: Response, response: globalThis.Response) {
  res.status(response.status);
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  // Live views are a stream that stays open: send each event as it comes
  res.flushHeaders();
  try {
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      res,
    );
  } catch (error) {
    // The browser went away: closing the tab ends a live view like this
    if ((error as { code?: string }).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      throw error;
    }
  }
}

export const router = createRouter();

router.post('/', async (req, res) => {
  const response = await fate.handleRequest(toFetchRequest(req, res));
  await sendFetchResponse(res, response);
});

router.all('/live', async (req, res) => {
  // Keep the session until the response finishes, also on a disconnect.
  using lifetime = new DisposableStack();
  const response = await fate.handleLiveRequest(
    toFetchRequest(req, res),
    lifetime,
  );
  await sendFetchResponse(res, response);
});
