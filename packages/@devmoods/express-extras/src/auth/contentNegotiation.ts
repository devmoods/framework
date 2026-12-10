import { type Request } from '../http/types.js';

const explicitHtmlPattern = /(?:^|,)\s*text\/html\s*(?:;|,|$)/i;

export function prefersHtml(req: Request) {
  const accept = req.get('accept');
  if (!accept || !explicitHtmlPattern.test(accept)) {
    return false;
  }

  return req.accepts(['html', 'json']) === 'html';
}
