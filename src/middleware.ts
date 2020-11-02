import bodyParser from 'body-parser';
import { RequestHandler } from 'express';

export { bodyParser, asyncMiddleware as route };

export function asyncMiddleware(fn: RequestHandler): RequestHandler {
  return (req, res, next) => {
    return Promise.resolve(fn(req, res, next))
      .then((result) => {
        if (
          Array.isArray(result) &&
          (result.length === 2 || result.length === 3) &&
          typeof result[0] === 'number'
        ) {
          const [status, body, headers = {}] = result;
          for (const header in headers) {
            res.setHeader(header, headers[header]);
          }
          res.status(status).send(body);
        } else if (typeof result !== 'undefined') {
          res.send(result);
        }
      })
      .catch(next);
  };
}
