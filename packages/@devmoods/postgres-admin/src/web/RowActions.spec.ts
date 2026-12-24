import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { type useDatabase, type useRowActionMutation } from './queries.js';
import { RowActions } from './RowActions.js';

const mutation = { isPending: false };

vi.mock('./queries.js', () => ({
  useDatabase: () =>
    ({
      data: { rowActions: { 'public.bookings': ['Cancel', 'Remind'] } },
    }) as unknown as ReturnType<typeof useDatabase>,
  useRowActionMutation: () =>
    mutation as ReturnType<typeof useRowActionMutation>,
}));

const render = (tableId: string) =>
  renderToStaticMarkup(createElement(RowActions, { tableId, pk: '1' }));

test('shows a button for each action of the table', () => {
  const texts = render('public.bookings')
    .split('</button>')
    .map((html) => html.replaceAll(/<[^>]+>/g, ''));

  expect(texts).toEqual(['Cancel', 'Remind', '']);
  expect(render('public.users')).toEqual('');
});

test('none can be clicked while one runs', () => {
  expect(render('public.bookings')).not.toContain('disabled=""');

  mutation.isPending = true;

  expect(render('public.bookings').match(/disabled=""/g)).toHaveLength(2);
});
