import { type SsrRenderOptions } from '@devmoods/express-extras/vite/types';
import { renderToReadableStream } from 'react-dom/server';
import {
  StaticRouterProvider,
  createStaticHandler,
  createStaticRouter,
} from 'react-router';

import { Document } from './frontend/Document.js';
import { setServerFetch } from './frontend/fetch.js';
import { routes } from './frontend/routes.js';

const { query } = createStaticHandler(routes);

/**
 * Renders the page as a stream. The loaders are done before the first byte,
 * so the status code and redirects are known.
 */
export async function render(
  req: Request,
  options: SsrRenderOptions,
): Promise<Response> {
  // The same for every page: `load()` gives it full URLs, and the user
  // comes from the request context, so pages at the same time do not mix.
  setServerFetch(options.fetch);
  const context = await query(req);

  // A loader redirected, e.g. to the login page
  if (context instanceof Response) {
    return context;
  }

  const router = createStaticRouter(routes, context);
  const { user } = (await options.getInitialData(req)) as Window['store'];
  const store: Window['store'] = {
    user,
    csrfToken: options.csrfToken,
    analyticsDomain: options.publicUrl.hostname,
  };

  const stream = await renderToReadableStream(
    <Document store={store} assets={options.assets}>
      <StaticRouterProvider
        router={router}
        context={context}
        nonce={options.nonce}
      />
    </Document>,
    {
      nonce: options.nonce,
      signal: req.signal,
      bootstrapModules: options.assets.scripts,
      // `<` as `\u003c`, so no text in the store can end the script.
      bootstrapScriptContent: `window.store = ${JSON.stringify(store).replaceAll('<', '\\u003c')};`,
    },
  );

  return new Response(stream, {
    // 404 when a loader did not find what the page is about
    status: context.statusCode,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
