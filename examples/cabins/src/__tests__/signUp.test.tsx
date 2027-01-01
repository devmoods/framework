// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';

import type * as FetchModule from '../frontend/fetch.js';

import { SignUpPage } from '../frontend/auth/SignUpPage.js';
import { fetch } from '../frontend/fetch.js';

vi.mock('../frontend/fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof FetchModule>()),
  fetch: vi.fn(),
}));

async function renderSignUp() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.location.href = 'http://localhost/auth/signup';
  const router = createMemoryRouter(
    [{ path: '/auth/signup', Component: SignUpPage }],
    { initialEntries: ['/auth/signup?next=%2Fcabins%23list'] },
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    router.dispose();
    vi.mocked(fetch).mockReset();
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(<RouterProvider router={router} />));

  for (const [name, value] of Object.entries({
    name: 'Kari',
    email: 'kari@example.com',
    password: 'password',
  })) {
    container.querySelector<HTMLInputElement>(`[name=${name}]`)!.value = value;
  }

  return {
    container,
    submit: () =>
      act(async () =>
        container.querySelector<HTMLButtonElement>('[type=submit]')!.click(),
      ),
  };
}

test('a sign-up is one request, and then the next page', async () => {
  vi.mocked(fetch).mockResolvedValue({} as never);
  const { submit } = await renderSignUp();

  await submit();

  expect(window.location.href).toBe('http://localhost/cabins#list');
  expect(vi.mocked(fetch).mock.calls).toEqual([
    [
      '/users',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'Kari',
          email: 'kari@example.com',
          password: 'password',
        }),
      },
    ],
  ]);
});

test('a sign-up that fails stays on the page and keeps what was typed', async () => {
  vi.mocked(fetch).mockRejectedValue(new Error('offline'));
  const { container, submit } = await renderSignUp();

  await submit();

  expect(window.location.href).toBe('http://localhost/auth/signup');
  expect(container.textContent).toContain('Could not reach the server');
  expect(container.querySelector<HTMLInputElement>('[name=email]')!.value).toBe(
    'kari@example.com',
  );
});
