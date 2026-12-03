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

  if (initialData.response) {
    return renderResponse(initialData.response, options);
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

/** A `Response` from render(), as from `renderToReadableStream()`. */
async function renderResponse(mode, options) {
  const encoder = new TextEncoder();

  if (mode === 'redirect') {
    return new Response(null, {
      status: 303,
      headers: [
        ['Location', '/next'],
        ['Set-Cookie', 'a=1; Path=/'],
        ['Set-Cookie', 'b=2; Path=/'],
      ],
    });
  }

  if (mode === 'broken') {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('<html>start'));
        },
        async pull(controller) {
          // After the start of the page is sent
          await new Promise((resolve) => setTimeout(resolve, 20));
          controller.error(new Error('the page broke'));
        },
      }),
      { headers: { 'Content-Type': 'text/html' } },
    );
  }

  if (mode === 'endless') {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('<html>start'));
        },
        cancel() {
          globalThis.endlessCancelled?.();
        },
      }),
      { headers: { 'Content-Type': 'text/html' } },
    );
  }

  // A path is read from the page, a URL is taken as it is.
  const api = await options.fetch('/api/hello');
  const data = await api.text();
  await options.fetch(new URL('http://localhost/api/hello'));
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('<!DOCTYPE html><html><body>'));
        controller.enqueue(
          encoder.encode(
            `<pre id="assets">${JSON.stringify(options.assets)}</pre>`,
          ),
        );
        controller.enqueue(encoder.encode(`<pre id="api">${data}</pre>`));
        controller.enqueue(encoder.encode('</body></html>'));
        controller.close();
      },
    }),
    {
      status: 201,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Page': '1' },
    },
  );
}
