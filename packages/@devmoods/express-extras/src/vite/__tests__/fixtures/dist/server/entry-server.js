export async function render(req, options) {
  const initialData = await options.getInitialData(req);

  if (initialData.shouldRedirect) {
    throw new Response('redirect', { status: 302 });
  }

  if (initialData.nullTitle) {
    return {
      html: '<title>{{ ssr-title }}</title>',
      context: { title: null },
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
