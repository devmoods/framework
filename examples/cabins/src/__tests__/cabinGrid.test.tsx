// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { CabinGrid } from '../frontend/components/CabinCard.js';
import * as stars from '../frontend/components/Stars.js';
import { type CabinSummary } from '../frontend/models.js';

test('sorting skips unchanged cards but a new review or stay updates them', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  const botn = {
    id: '1',
    slug: 'botn',
    name: 'Botn',
    region: 'West',
    summary: '',
    bedrooms: 2,
    altitude: 900,
    guests: 4,
    pricePerNight: 1000,
    rating: null,
    reviewCount: 0,
  };
  const ridge = { ...botn, id: '2', slug: 'ridge', name: 'Ridge' };

  const show = (cabins: CabinSummary[], search = '') =>
    act(async () =>
      root.render(
        <MemoryRouter>
          <CabinGrid cabins={cabins} search={search} titleAs="h2" />
        </MemoryRouter>,
      ),
    );

  const ratings = vi.spyOn(stars, 'Stars');
  const initial = [botn, ridge];
  await show(initial);
  ratings.mockClear();

  // The old results stay on screen while the next search loads.
  await show(initial);
  const reviewed = { ...ridge, rating: 5, reviewCount: 1 };
  const sorted = [reviewed, { ...botn }];
  await show(sorted);

  expect(
    [...container.querySelectorAll('h2')].map((h) => h.textContent),
  ).toEqual(['Ridge', 'Botn']);
  expect(container.querySelector('li')?.textContent).toContain(
    '5 of 5 stars, 1 review',
  );
  expect(ratings).toHaveBeenCalledTimes(1);

  await show(sorted, '?guests=3');

  expect(container.querySelector('a')?.getAttribute('href')).toBe(
    '/cabins/ridge?guests=3',
  );
});
