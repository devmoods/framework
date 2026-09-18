export async function render(req, options) {
  const initialData = await options.getInitialData(req);

  if (initialData.shouldRedirect) {
    throw new Response('redirect', { status: 302 });
  }

  if (initialData.nullMetadata) {
    return {
      html: '<title>{{ ssr-title }}</title>',
      context: { title: null },
    };
  }

  return {
    html: 'Hello World',
  };
}
