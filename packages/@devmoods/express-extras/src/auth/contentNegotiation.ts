import { type HttpRequest } from '../http.js';

const explicitHtmlPattern = /(?:^|,)\s*text\/html\s*(?:;|,|$)/i;

export function prefersHtml(req: HttpRequest) {
  const accept = req.get('accept');
  if (!accept || !explicitHtmlPattern.test(accept)) {
    return false;
  }

  return req.accepts(['html', 'json']) === 'html';
}
