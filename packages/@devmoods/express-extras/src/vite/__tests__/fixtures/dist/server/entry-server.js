import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';

export async function render(req, options) {
  const initialData = await options.getInitialData(req);

  if (initialData.shouldRedirect) {
    const headers = new Headers();
    if (initialData.redirectLocation) {
      headers.set('Location', initialData.redirectLocation);
    }
    if (initialData.redirectCookie) {
      headers.append('Set-Cookie', initialData.redirectCookie);
    }
    throw new Response('redirect', { status: 302, headers });
  }

  if (initialData.notFound) {
    return {
      html: 'Not Found',
      status: 404,
    };
  }

  if (initialData.nullTitle) {
    return {
      html: `<head>${options.placeholders}</head>`,
      context: { title: null },
    };
  }

  if (initialData.userText) {
    // Puts user text in a text node, an attribute and an inline data script,
    // like a real app would.
    const html = renderToString(
      h(
        'html',
        null,
        h('head', null, options.placeholders),
        h(
          'body',
          null,
          h('p', null, initialData.userText),
          h('input', { defaultValue: initialData.userText }),
          h('script', {
            nonce: options.nonce,
            dangerouslySetInnerHTML: {
              __html: `window.store = ${JSON.stringify(JSON.stringify(initialData))}`,
            },
          }),
        ),
      ),
    );

    return {
      html,
      context: { title: '<title>The title</title>' },
    };
  }

  if (initialData.helmetTags) {
    return {
      html: `<head>${options.placeholders}</head>`,
      context: {
        title: { toString: () => '<title>Product</title>' },
        meta: { toString: () => '' },
        link: {
          toString: () =>
            '<link rel="canonical" href="https://example.com/p/1"/>',
        },
        script: {
          toString: () =>
            '<script type="application/ld+json">{"@type":"Product"}</script>',
        },
      },
    };
  }

  return {
    html: 'Hello World',
  };
}
