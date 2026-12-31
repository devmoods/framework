// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

vi.mock('../LoggedIn.js', () => ({}));

const token = () => Response.json({ token: 'csrf' });

/** Opens `path` logged out. `answerCsrf` answers the requests for a token. */
async function openLogin(path: string, answerCsrf: () => Response = token) {
  // `csrfFetch` keeps its token, so each test needs its own
  vi.resetModules();
  const { RequireSession } = await import('../session.js');
  const { LoginLinkPage, LoginPage } = await import('./LoginPage.js');

  const requests: Request[] = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const request = new Request(input);
    requests.push(request);
    switch (new URL(request.url).pathname) {
      case '/api/v1/csrf':
        return answerCsrf();
      case '/api/v1/auth/me':
        return Response.json({}, { status: 401 });
      case '/api/v1/auth/passwordless/request-token':
        return Response.json({ challengeId: 'challenge' }, { status: 202 });
      default:
        return Response.json({ token: 'access' }, { status: 201 });
    }
  });

  // A form is only sent when it is in the document
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const session = (
    <RequireSession login={<LoginPage />} loading={null} failed={() => null}>
      {null}
    </RequireSession>
  );
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/login/:token" element={<LoginLinkPage />} />
          <Route path="/" element={session} />
        </Routes>
      </MemoryRouter>,
    ),
  );

  return {
    container,
    requests,
    calls: () =>
      requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`),
    async sendCode() {
      const input = container.querySelector('input')!;
      await act(async () => {
        // React only sees a change made with the setter of the element
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'ola@example.com');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('button[type=submit]')!
          .click(),
      );
    },
  };
}

test('the login link gets the CSRF token early but waits for a click to log in', async () => {
  const assign = vi
    .spyOn(window.location, 'assign')
    .mockImplementation(() => {});
  const { container, requests, calls } = await openLogin('/login/link');

  expect(calls()).toEqual(['GET /api/v1/csrf']);

  await act(async () => container.querySelector('button')!.click());

  expect(calls()).toEqual([
    'GET /api/v1/csrf',
    'POST /api/v1/auth/passwordless/login',
  ]);

  const login = requests[1]!;

  expect(login.headers.get('X-CSRF-Token')).toBe('csrf');
  expect(await login.json()).toEqual({ type: 'token', token: 'link' });
  expect(assign).toHaveBeenCalledExactlyOnceWith('/');
});

test('the login form has the CSRF token before the click', async () => {
  const { container, requests, calls, sendCode } = await openLogin('/');

  expect(calls()).toEqual(['GET /api/v1/csrf', 'GET /api/v1/auth/me']);

  await sendCode();

  expect(calls().slice(2)).toEqual([
    'POST /api/v1/auth/passwordless/request-token',
  ]);
  expect(requests[2]!.headers.get('X-CSRF-Token')).toBe('csrf');
  expect(await requests[2]!.json()).toEqual({ email: 'ola@example.com' });
  expect(container.textContent).toContain('The code we sent to');
});

test('the login form gets a new CSRF token when the early request failed', async () => {
  const answers = [new Response(null, { status: 503 }), token()];
  const { container, requests, calls, sendCode } = await openLogin('/', () =>
    answers.shift()!,
  );

  expect(container.textContent).toContain('Send code');

  await sendCode();

  expect(calls().slice(2)).toEqual([
    'GET /api/v1/csrf',
    'POST /api/v1/auth/passwordless/request-token',
  ]);
  expect(requests[3]!.headers.get('X-CSRF-Token')).toBe('csrf');
  expect(container.textContent).toContain('The code we sent to');
});
