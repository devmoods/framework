import { type SsrAssets } from '@devmoods/express-extras/vite/types';
import { type ReactNode } from 'react';
import { preinit, preloadModule } from 'react-dom';

import { AuthProvider } from './auth/AuthContext.js';
import { Root } from './Root.js';

/**
 * The whole page. The server renders it as a stream, and the client hydrates
 * the document with the same tree.
 */
export function Document({
  store,
  assets,
  children,
}: {
  store: Window['store'];
  /** Only on the server. React puts them in `<head>` once. */
  assets?: SsrAssets;
  children: ReactNode;
}) {
  for (const href of assets?.styles ?? []) {
    preinit(href, { as: 'style', precedence: 'default' });
  }
  for (const href of assets?.modulePreloads ?? []) {
    preloadModule(href);
  }

  return (
    <html lang="en">
      <head>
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
          precedence="fonts"
        />
        <meta name="csrf-token" content={store.csrfToken} />
        <script async data-domain={store.analyticsDomain} src="/analytics.js" />
      </head>
      <body>
        <Root>
          <AuthProvider currentUser={store.user}>{children}</AuthProvider>
        </Root>
      </body>
    </html>
  );
}
