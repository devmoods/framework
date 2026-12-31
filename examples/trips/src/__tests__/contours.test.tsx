import { renderToStaticMarkup } from 'react-dom/server';

import { Contours } from '../frontend/components/Contours.js';

function draw(seed: string) {
  return renderToStaticMarkup(<Contours seed={seed} />);
}

test('each trip keeps its hill when switching between trips', () => {
  const first = '0ae254e0-4c50-455a-b836-307921619957';
  const second = '0ae254e0-4c50-455a-b836-307921794175';
  const hill = draw(first);

  expect(draw(second)).not.toBe(hill);
  expect(draw(first)).toBe(hill);
});

test('remounting a trip reuses its drawing until 128 others replace it', () => {
  const hill = draw('trip-0');

  for (let i = 1; i < 128; i++) {
    draw(`trip-${i}`);
  }

  const sin = vi.spyOn(Math, 'sin');

  expect(draw('trip-0')).toBe(hill);
  expect(sin.mock.calls).toHaveLength(0);

  draw('trip-128');
  sin.mockClear();

  expect(draw('trip-0')).toBe(hill);
  expect(sin).toHaveBeenCalled();
});
