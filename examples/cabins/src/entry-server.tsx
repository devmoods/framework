import {
  type SsrRenderOptions,
  type SsrRenderResult,
} from '@devmoods/express-extras/vite/types';
import { renderToReadableStream, renderToString } from 'react-dom/server';
import {
  StaticRouterProvider,
  createStaticHandler,
  createStaticRouter,
} from 'react-router';

import { AuthProvider } from './frontend/auth/AuthContext.js';
import { Root, type HelmetServerState } from './frontend/Root.js';
import { routes } from './frontend/routes.js';

export async function render(
  req: Request,
  options: SsrRenderOptions,
): Promise<SsrRenderResult> {
  const { query } = createStaticHandler(routes);
  const context = await query(req);

  // A loader redirected, e.g. to the login page
  if (context instanceof Response) {
    throw context;
  }

  const router = createStaticRouter(routes, context);

  let helmetState: HelmetServerState | undefined;

  const initialData = (await options.getInitialData(req)) as Window['store'];

  // Rendered on its own and not as a part of the document below, so it is the
  // same tree as in entry-client.tsx. `useId` gives other IDs otherwise.
  //
  // As a stream, because only that takes the nonce for the scripts React adds,
  // and waits for lazy parts.
  const stream = await renderToReadableStream(
    <Root
      onHelmetServerState={(state) => {
        helmetState = state;
      }}
    >
      <AuthProvider currentUser={initialData.user}>
        <StaticRouterProvider
          router={router}
          context={context}
          nonce={options.nonce}
        />
      </AuthProvider>
    </Root>,
    { nonce: options.nonce },
  );
  await stream.allReady;
  const app = await new Response(stream).text();

  const html = renderToString(
    <html lang="en">
      <head>
        {options.useDevServer && (
          <script type="module" nonce={options.nonce}>
            {options.preamble}
          </script>
        )}
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#24483e" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          rel="preconnect"
          href="https://fonts.gstatic.com"
          crossOrigin="anonymous"
        />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700&family=Young+Serif&display=swap"
        />

        {options.placeholders}

        <meta name="csrf-token" content={options.csrfToken} />
      </head>
      <body>
        <div id="root" dangerouslySetInnerHTML={{ __html: app }} />
        {options.useDevServer && (
          <script type="module" src="/src/entry-client.tsx" />
        )}
        <script
          defer
          data-domain={options.publicUrl.hostname}
          src="/analytics.js"
        />
        <script nonce={options.nonce}>
          {`window.store = ${JSON.stringify(initialData)};`}
        </script>
      </body>
    </html>,
  );

  return {
    html,
    context: helmetState,
    // 404 when a loader did not find what the page is about
    status: context.statusCode,
  };
}
