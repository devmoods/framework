export async function render(req, options) {
  const initialData = await options.getInitialData(req);

  if (initialData.shouldRedirect) {
    throw new Response('redirect', { status: 302 });
  }

  return {
    html: 'Hello World',
  };
}
