import {
  createFetchRequest,
  generateCsrfToken,
} from '@devmoods/express-extras';
import { type SsrRenderOptions } from '@devmoods/express-extras/vite/types';
import type * as express from 'express';
import { renderToString } from 'react-dom/server';
import {
  StaticRouterProvider,
  createStaticHandler,
  createStaticRouter,
} from 'react-router';

import { Root, routes } from './frontend/Root.js';

export async function render(
  req: express.Request,
  res: express.Response,
  {
    useDevServer,
    placeholders,
    nonce,
    preamble,
    getInitialData,
  }: SsrRenderOptions,
) {
  const { query } = createStaticHandler(routes);
  const internalRequest = createFetchRequest(req);
  const context = await query(internalRequest);

  if (context instanceof Response) {
    throw context;
  }

  const router = createStaticRouter(routes, context);

  const helmetContext: Record<string, any> = {};

  const csrfToken = generateCsrfToken(req, res);

  const initialData = await getInitialData(req.path);

  const html = renderToString(
    <html lang="en">
      <head>
        <style>{`body { visibility: hidden; opacity: 0.0 }`}</style>

        {useDevServer && (
          <script type="module" nonce={nonce}>
            {preamble}
          </script>
        )}
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, shrink-to-fit=no"
        />
        <meta name="theme-color" content="#FFFFFF" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content="express-extras" />

        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />

        {placeholders}

        <meta name="csrf-token" content={csrfToken} />
      </head>
      <body>
        <div id="root">
          <Root helmetContext={helmetContext}>
            <StaticRouterProvider
              router={router}
              context={context}
              nonce={nonce}
            />
          </Root>
        </div>
        {useDevServer && <script type="module" src="/src/entry-client.tsx" />}
        <script defer data-domain="devmoods.com" src="/analytics.js" />
        <script nonce={nonce}>
          {`window.store = ${JSON.stringify(initialData)};`}
        </script>
      </body>
    </html>,
  );

  return {
    html,
    context: helmetContext.helmet,
  };
}
