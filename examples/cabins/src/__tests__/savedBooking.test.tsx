// @vitest-environment happy-dom
import { ToastProvider } from '@devmoods/ui';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';

import { AuthProvider } from '../frontend/auth/AuthContext.js';
import { BookingPanel } from '../frontend/components/BookingPanel.js';
import { type Booking } from '../frontend/models.js';
import { BookingPage, bookingLoader } from '../frontend/pages/BookingPage.js';
import { getSavedBooking, showSavedBooking } from '../frontend/savedBooking.js';

const WAIT_MS = 5000;

const cabin = {
  id: '1',
  slug: 'botn',
  name: 'Botn',
  region: 'West',
  summary: '',
  description: '',
  amenities: [],
  bedrooms: 2,
  altitude: 900,
  guests: 4,
  pricePerNight: 1000,
  rating: null,
  reviewCount: 0,
};

const user = {
  id: '1',
  name: 'Kari',
  email: 'kari@example.com',
  isEmailVerified: true,
  isSuperuser: false,
  isMember: false,
};

const booking: Booking = {
  id: '7d0cf3a5-5a0c-4c3b-9d0e-1f8f3e1f0a11',
  checkIn: '2027-04-10',
  checkOut: '2027-04-12',
  guests: 2,
  totalPrice: 2500,
  status: 'confirmed',
  cabin: { slug: 'botn', name: 'Botn', region: 'West' },
  canCancel: true,
  canReview: false,
};

/** The pages with a simulated API, and the requests they send to it. */
function renderPages(url: string, answers: Record<string, Response[]>) {
  vi.setSystemTime(new Date('2027-04-06T12:00:00'));
  window.location.href = 'http://localhost/';

  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const key = `${request.method} ${new URL(request.url).pathname}`;
      requests.push(key);
      return answers[key]!.shift()!;
    },
  );

  const router = createMemoryRouter(
    [
      {
        path: '/cabins/botn',
        element: <BookingPanel cabin={cabin} bookedRanges={[]} />,
      },
      {
        path: '/bookings/:id',
        loader: bookingLoader,
        HydrateFallback: () => null,
        element: <BookingPage />,
      },
    ],
    { initialEntries: [url] },
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  onTestFinished(() => {
    root.unmount();
    container.remove();
    router.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  root.render(
    <ToastProvider>
      <AuthProvider currentUser={user}>
        <RouterProvider router={router} />
      </AuthProvider>
    </ToastProvider>,
  );

  const click = async (name: string, isInDialog = false) => {
    const button = await vi.waitUntil(
      () =>
        [...document.querySelectorAll('button')].find(
          (element) =>
            element.textContent === name &&
            !element.disabled &&
            Boolean(element.closest('[role$=dialog]')) === isInDialog,
        ),
      WAIT_MS,
    );
    button.click();
  };

  return { router, requests, click };
}

const waitForText = (text: string) =>
  vi.waitFor(() => {
    expect(document.body.textContent).toContain(text);
  }, WAIT_MS);

const stayUrl = '/cabins/botn?checkIn=2027-04-10&checkOut=2027-04-12';
const bookingUrl = `/bookings/${booking.id}`;
const bookingApi = `/api/v1/bookings/${booking.id}`;

test('a new booking is shown without asking the API for it again', async () => {
  const { router, requests, click } = renderPages(stayUrl, {
    'POST /api/v1/bookings': [Response.json(booking, { status: 201 })],
    [`GET ${bookingApi}`]: [Response.json({ ...booking, guests: 3 })],
  });

  await click('Book');

  await waitForText('The cabin is yours');

  expect(router.state.location.pathname).toBe(bookingUrl);
  expect(document.body.textContent).toContain('Guests2');
  expect(requests).toEqual(['POST /api/v1/bookings']);

  // The next visit gets it as it is then
  await router.navigate(stayUrl);
  await router.navigate(bookingUrl);

  await waitForText('Guests3');

  expect(requests).toEqual(['POST /api/v1/bookings', `GET ${bookingApi}`]);
});

test('a booking that fails stays on the cabin page', async () => {
  const { router, requests, click } = renderPages(stayUrl, {
    'POST /api/v1/bookings': [
      Response.json({ detail: 'Somebody was faster' }, { status: 409 }),
    ],
  });

  await click('Book');

  await waitForText('Somebody was faster');

  expect(router.state.location.pathname).toBe('/cabins/botn');
  expect(requests).toEqual(['POST /api/v1/bookings']);
});

test('a cancelled booking is shown without asking the API for it again', async () => {
  const cancelled = { ...booking, status: 'cancelled', canCancel: false };
  const { router, requests, click } = renderPages(bookingUrl, {
    [`GET ${bookingApi}`]: [
      Response.json(booking),
      Response.json({ ...cancelled, guests: 3 }),
    ],
    [`DELETE ${bookingApi}`]: [Response.json(cancelled)],
  });

  await click('Cancel stay');
  await click('Cancel stay', true);

  await waitForText('This stay is cancelled');

  expect(document.body.textContent).not.toContain('Cancel stay');
  expect(requests).toEqual([`GET ${bookingApi}`, `DELETE ${bookingApi}`]);

  // A reload gets it as it is then
  await router.revalidate();

  await waitForText('Guests3');
});

test('a booking that can not be cancelled is still shown as it was', async () => {
  const { requests, click } = renderPages(bookingUrl, {
    [`GET ${bookingApi}`]: [Response.json(booking)],
    [`DELETE ${bookingApi}`]: [
      Response.json({ detail: 'Too late' }, { status: 409 }),
    ],
  });

  await click('Cancel stay');
  await click('Cancel stay', true);

  await waitForText('Too late');

  expect(document.body.textContent).not.toContain('This stay is cancelled');
  expect(requests).toEqual([`GET ${bookingApi}`, `DELETE ${bookingApi}`]);
});

test('the saved booking is only for its own page, and gone when that fails', async () => {
  await expect(
    showSavedBooking(booking, async () => {
      expect(getSavedBooking(booking.id)).toBe(booking);
      expect(getSavedBooking('another')).toBeUndefined();

      throw new Error('no page');
    }),
  ).rejects.toThrow('no page');

  expect(getSavedBooking(booking.id)).toBeUndefined();
});
