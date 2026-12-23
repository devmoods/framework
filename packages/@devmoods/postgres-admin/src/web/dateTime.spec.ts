import {
  isPlainDate,
  parseTimestamp,
  toTimestamp,
  updateTimestamp,
} from './dateTime.js';

beforeAll(() => {
  vi.stubEnv('TZ', 'Europe/Oslo');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

test('isPlainDate is false for dates the picker can not show', () => {
  expect(isPlainDate('2027-01-01')).toEqual(true);

  for (const value of [
    '',
    'infinity',
    '0044-03-15 BC',
    '0001-01-01',
    '10000-01-01',
    '2027-01-01T00:00:00',
  ]) {
    expect(isPlainDate(value)).toEqual(false);
  }
});

test('a timestamptz is shown and saved in the zone of the browser', () => {
  const winter = { date: '2027-01-01', time: '00:30:05' };
  const summer = { date: '2027-07-01', time: '00:30:05' };

  expect(parseTimestamp('2026-12-31T23:30:05.123456+00:00', true)).toEqual(
    winter,
  );
  expect(parseTimestamp('2026-12-31T23:30:05Z', true)).toEqual(winter);
  expect(toTimestamp(winter, true)).toEqual('2026-12-31T23:30:05.000Z');

  expect(parseTimestamp('2027-06-30T18:30:05-04:00', true)).toEqual(summer);
  expect(toTimestamp(summer, true)).toEqual('2027-06-30T22:30:05.000Z');
});

test('a timestamptz can be a column default', () => {
  expect(parseTimestamp('2027-01-01 00:00:00+01', true)).toEqual({
    date: '2027-01-01',
    time: '00:00:00',
  });
});

test('a timestamp without time zone is shown and saved as it is', () => {
  const value = { date: '2027-01-01', time: '00:00:00' };

  expect(parseTimestamp('2027-01-01T00:00:00.5', false)).toEqual(value);
  expect(toTimestamp(value, false)).toEqual('2027-01-01T00:00:00');
});

test('values the pickers can not show are null', () => {
  for (const value of [
    '',
    'infinity',
    '-infinity',
    '0044-03-15T00:00:00 BC',
    '0001-01-01T00:00:00+00:00',
    '10000-01-01T00:00:00+00:00',
    // Local time in Oslo before 1895
    '1850-01-01T00:00:00+00:53:28',
    '2027-01-01',
  ]) {
    expect(parseTimestamp(value, true)).toBeNull();
  }
});

test('the microseconds stay when the same time is picked again', () => {
  const value = '2026-12-31T23:30:05.123456+00:00';
  const same = { date: '2027-01-01', time: '00:30:05' };

  expect(updateTimestamp(value, same, true)).toEqual(value);
  expect(updateTimestamp(value, { ...same, time: '00:30:06' }, true)).toEqual(
    '2026-12-31T23:30:06.000Z',
  );
  expect(updateTimestamp(value, { ...same, date: '2027-01-02' }, true)).toEqual(
    '2027-01-01T23:30:05.000Z',
  );
  expect(updateTimestamp(value, null, true)).toBeNull();
  expect(updateTimestamp(null, same, false)).toEqual('2027-01-01T00:30:05');
  expect(updateTimestamp(null, null, true)).toBeNull();
});
