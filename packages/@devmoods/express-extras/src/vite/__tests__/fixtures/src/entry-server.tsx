import { renderToString } from 'react-dom/server';

import { type SsrRenderOptions } from '../../../types.js';

import './style.css';

import './Styled.js';
import './inline.css?inline';

export async function render(req: Request, options: SsrRenderOptions) {
  const initialData = (await options.getInitialData(req)) as {
    shouldRedirect?: boolean;
    userText?: string;
    response?: boolean;
  };

  if (initialData.response) {
    return new Response(JSON.stringify(options.assets), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (initialData.shouldRedirect) {
    throw new Response('redirect', { status: 302 });
  }

  const html = renderToString(
    <html lang="en">
      <head>
        {options.useDevServer && (
          <script type="module" nonce={options.nonce}>
            {options.preamble}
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

        {options.placeholders}

        <meta name="csrf-token" content={options.csrfToken} />
      </head>
      <body>
        <div id="root">
          <h1>Hello World!</h1>
          {initialData.userText && <p>{initialData.userText}</p>}
          {initialData.userText && (
            <input defaultValue={initialData.userText} />
          )}
        </div>
        {options.useDevServer && (
          <script type="module" src="/src/entry-client.tsx" />
        )}
        <script
          defer
          data-domain={options.publicUrl.hostname}
          src="/analytics.js"
        />
        <script
          nonce={options.nonce}
          dangerouslySetInnerHTML={{
            __html: `window.store = ${JSON.stringify(JSON.stringify(initialData))}`,
          }}
        />
      </body>
    </html>,
  );

  return {
    html,
    context: { title: '<title>The title</title>' },
  };
}
