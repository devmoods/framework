import type * as ReactRouter from 'react-router';

import { HttpError } from '@devmoods/fetch';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useRouteError } from 'react-router';

import { ErrorPage } from './ErrorPage.js';
import { routes } from './router.js';

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactRouter>()),
  useRouteError: vi.fn<typeof useRouteError>(),
}));

// It reads the CSRF token from the page when it is imported.
vi.mock('./api.client.js', () => ({}));

function render(error: unknown) {
  vi.mocked(useRouteError).mockReturnValue(error);

  return renderToStaticMarkup(createElement(ErrorPage));
}

test('says what is wrong and has a button to try again', () => {
  const html = render(new Error('Failed to fetch'));

  expect(html).toContain('Failed to fetch');
  expect(html).toContain('Try again');
});

test('has no button when the API can not use the request', () => {
  const html = render(new HttpError(new Response(null, { status: 400 })));

  expect(html).toContain('Could not show the page');
  expect(html).not.toContain('Try again');
});

test('is also the error page when the list of tables does not load', () => {
  expect(routes[0].errorElement).toMatchObject({ type: ErrorPage });
});
