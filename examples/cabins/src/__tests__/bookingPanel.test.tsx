// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createMemoryRouter,
  RouterProvider,
  useLoaderData,
} from 'react-router';

import { BookingPanel } from '../frontend/components/BookingPanel.js';
import * as availability from '../shared/availability.js';

test('the calendar skips guest changes but follows bookings and the local day', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.setSystemTime(new Date('2027-04-06T12:00:00'));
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
  let bookedRanges = [{ checkIn: '2027-04-12', checkOut: '2027-04-14' }];
  const loader = () => bookedRanges;
  const router = createMemoryRouter([
    {
      path: '/',
      loader,
      HydrateFallback: () => null,
      Component() {
        const ranges = useLoaderData<typeof loader>();
        return <BookingPanel cabin={cabin} bookedRanges={ranges} />;
      },
    },
  ]);
  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
    router.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(<RouterProvider router={router} />));

  const day = (date: string) =>
    container.querySelector<HTMLButtonElement>(`[data-date="${date}"]`)!;
  const addGuest =
    container.querySelector<HTMLButtonElement>('#guests + button')!;
  const next = () =>
    new URL(container.querySelector('a')!.href).searchParams.get('next');

  expect(day('2027-04-06').disabled).toBe(false);
  expect(day('2027-04-12').disabled).toBe(true);

  await act(async () => day('2027-04-10').click());

  // A guest can leave the day the next one arrives.
  expect(day('2027-04-12').disabled).toBe(false);
  expect(day('2027-04-13').disabled).toBe(true);

  await act(async () => day('2027-04-12').click());

  const checks = vi.spyOn(availability, 'isNightBooked');
  vi.setSystemTime(new Date('2027-04-06T12:01:00'));
  await act(async () => addGuest.click());

  expect(next()).toBe(
    '/cabins/botn?checkIn=2027-04-10&checkOut=2027-04-12&guests=3',
  );
  expect(checks).not.toHaveBeenCalled();

  bookedRanges = [{ checkIn: '2027-04-10', checkOut: '2027-04-11' }];
  await act(async () => router.revalidate());

  expect(day('2027-04-10').disabled).toBe(true);
  expect(day('2027-04-12').disabled).toBe(false);

  vi.setSystemTime(new Date('2027-04-07T00:01:00'));
  await act(async () => addGuest.click());

  expect(day('2027-04-06').disabled).toBe(true);
});
