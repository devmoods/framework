import { type Trip } from '../api/trips.js';
import { templates } from '../frontend/templates.js';
import { mergeTrips } from '../frontend/trips.js';
import {
  addDays,
  formatDay,
  formatDays,
  fromDay,
  isDay,
  listDays,
  toDay,
} from '../shared/days.js';
import { pickChanged } from '../shared/pickChanged.js';
import { getBalances, settle, type Expense } from '../shared/settle.js';
import { describeUserAgent } from '../shared/userAgent.js';

const expense = (
  amount: number,
  paidById: string,
  sharedBy: string[],
): Expense => ({ id: 'id', amount, paidById, sharedBy });

describe('getBalances', () => {
  test('splits between the ones it is for', () => {
    expect(
      getBalances([
        expense(9000, 'ola', ['ola', 'kari', 'per']),
        expense(2000, 'kari', ['per']),
      ]),
    ).toEqual(
      new Map([
        ['ola', 6000],
        ['kari', -1000],
        ['per', -5000],
      ]),
    );
  });

  test('adds up to zero when it can not be split', () => {
    const balances = getBalances([expense(100, 'ola', ['per', 'ola', 'kari'])]);

    expect([...balances.values()].reduce((a, b) => a + b)).toBe(0);
    // The same on all devices, whatever the order is
    expect(balances).toEqual(
      getBalances([expense(100, 'ola', ['kari', 'ola', 'per'])]),
    );
  });

  test('takes an expense that is for nobody, or twice for somebody', () => {
    expect(getBalances([expense(100, 'ola', [])])).toEqual(new Map());
    expect(getBalances([expense(100, 'ola', ['kari', 'kari'])])).toEqual(
      new Map([
        ['ola', 100],
        ['kari', -100],
      ]),
    );
  });
});

describe('settle', () => {
  test('is empty when all are even', () => {
    expect(settle(new Map())).toEqual([]);
    expect(settle(new Map([['ola', 0]]))).toEqual([]);
  });

  test('makes everybody even, with few payments', () => {
    const balances = new Map([
      ['a', 5000],
      ['b', 1500],
      ['c', -4000],
      ['d', -2000],
      ['e', -500],
    ]);
    const payments = settle(balances);

    for (const { from, to, amount } of payments) {
      expect(amount).toBeGreaterThan(0);

      balances.set(from, balances.get(from)! + amount);
      balances.set(to, balances.get(to)! - amount);
    }

    expect(new Set(balances.values())).toEqual(new Set([0]));
    expect(payments.length).toBeLessThan(5);
  });
});

test('days', () => {
  expect(isDay('2028-02-29')).toBe(true);

  for (const day of ['2026-02-29', '2026-99-99', '2026-1-1', '']) {
    expect(isDay(day)).toBe(false);
  }

  expect(toDay(new Date(2026, 0, 5))).toBe('2026-01-05');
  expect(fromDay('2026-01-05')).toEqual(new Date(2026, 0, 5));

  for (const day of ['2026-03-29', '2028-02-29', '0050-12-31']) {
    expect(toDay(fromDay(day))).toBe(day);
  }

  expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
  expect(listDays('2026-02-27', '2026-03-01')).toEqual([
    '2026-02-27',
    '2026-02-28',
    '2026-03-01',
  ]);
  expect(listDays('2026-03-02', '2026-03-01')).toEqual([]);
  expect(listDays('2026-01-01', '2126-01-01')).toHaveLength(60);

  expect(formatDays(null, null)).toBe('No dates yet');
  expect(formatDays('2026-05-01', '2026-05-01')).toBe('1 May');
  expect(formatDays('2026-05-01', '2026-05-03')).toBe('1–3 May');
  expect(formatDays('2026-04-30', '2026-05-03')).toBe('30 Apr – 3 May');
});

test('the plan shows the weekday and expenses show a short date', () => {
  expect(formatDay('2028-02-29')).toBe('Tuesday 29 February');
  expect(formatDays('2028-02-29', null)).toBe('29 Feb');
});

test('formatting an invalid day throws', () => {
  expect(() => formatDay('invalid')).toThrow(RangeError);
  expect(() => formatDays('2026-05-01', '2026-05-99')).toThrow(RangeError);
});

test('more days reuse the date formatters', () => {
  function formatTrip(year: number) {
    formatDay(`${year}-05-01`);
    formatDays(`${year}-05-01`, `${year}-05-03`);
  }

  formatTrip(2026);
  const formatter = vi.spyOn(Intl, 'DateTimeFormat');

  formatTrip(2027);

  expect(formatter).not.toHaveBeenCalled();
});

test('pickChanged', () => {
  expect(
    pickChanged(
      { name: 'Rope', people: ['a'], note: '' },
      { name: 'Rope', people: ['a', 'b'], note: '' },
    ),
  ).toEqual({ people: ['a', 'b'] });
});

test('mergeTrips keeps what the server has not heard of', () => {
  const trip = (id: string, name = id): Trip => ({
    id,
    name,
    role: 'owner',
    members: [],
  });

  expect(
    mergeTrips(
      [trip('known', 'Old name'), trip('unsent'), trip('gone')],
      [trip('known'), trip('new')],
      (tripId) => tripId === 'unsent',
    ).map(({ name }) => name),
  ).toEqual(['known', 'new', 'unsent']);
});

test('the templates have no duplicates', () => {
  for (const { items } of templates) {
    const names = items.map(({ name }) => name);

    expect(new Set(names).size).toBe(names.length);
  }
});

test.each([
  [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
    'Safari on iPhone',
  ],
  [
    'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
    'Chrome on Android',
  ],
  [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
    'Edge on Windows',
  ],
  [
    'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0',
    'Firefox on Linux',
  ],
  ['Firefox/145.0', 'Firefox'],
  ['curl/8.7.1', 'Unknown device'],
  [undefined, 'Unknown device'],
])('describeUserAgent(%s)', (userAgent, expected) => {
  expect(describeUserAgent(userAgent)).toBe(expected);
});
