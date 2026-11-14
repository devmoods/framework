import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';

export async function render(req, options) {
  const initialData = await options.getInitialData(req);

  if (initialData.shouldRedirect) {
    throw new Response('redirect', { status: 302 });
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

  return {
    html: 'Hello World',
  };
}
