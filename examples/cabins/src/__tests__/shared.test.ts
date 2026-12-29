import { parseSearch, pickStay } from '../frontend/search.js';
import { isNightBooked, isStayAvailable } from '../shared/availability.js';
import {
  addDays,
  countNights,
  formatDate,
  formatDateRange,
  fromLocalDate,
  isIsoDate,
  today,
} from '../shared/dates.js';
import { calculatePrice } from '../shared/pricing.js';

describe('dates', () => {
  test('are real dates', () => {
    expect(isIsoDate('2028-02-29')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('2026-2-1')).toBe(false);
    expect(isIsoDate('2026-01-01T00:00')).toBe(false);
  });

  test('are not moved by daylight saving time', () => {
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
    expect(countNights('2026-03-28', '2026-03-30')).toBe(2);
    expect(countNights('2026-10-24', '2026-10-26')).toBe(2);
  });

  test('today is the date in Norway', () => {
    expect(today(new Date('2026-07-01T22:30:00Z'))).toBe('2026-07-02');
    expect(today(new Date('2026-12-31T22:30:00Z'))).toBe('2026-12-31');
  });

  test('a local date keeps its day', () => {
    expect(fromLocalDate(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  test('invalid dates and incomplete ranges display no text', () => {
    expect(formatDate('invalid')).toBe('');
    expect(formatDateRange('invalid', '2026-05-04')).toBe('');
    expect(formatDateRange('2026-05-01', '2026-05-99')).toBe('');
    expect(formatDate('2028-02-29')).toBe('29 Feb 2028');
  });

  test('more stays reuse the date formatters', () => {
    function formatStays(year: number) {
      today(new Date(`${year}-05-01T12:00:00Z`));
      formatDateRange(`${year}-05-01`, `${year}-05-04`);
      formatDateRange(`${year}-05-30`, `${year}-06-02`);
    }

    formatStays(2026);
    const formatter = vi.spyOn(Intl, 'DateTimeFormat');

    formatStays(2027);

    expect(formatter).not.toHaveBeenCalled();
  });

  test('a range does not say the same thing twice', () => {
    expect(formatDateRange('2026-05-01', '2026-05-04')).toBe('1–4 May 2026');
    expect(formatDateRange('2026-05-30', '2026-06-02')).toBe(
      '30 May – 2 Jun 2026',
    );
    expect(formatDateRange('2026-09-30', '2026-10-02')).toBe(
      '30 Sep – 2 Oct 2026',
    );
    expect(formatDateRange('2026-12-30', '2027-01-02')).toBe(
      '30 Dec 2026 – 2 Jan 2027',
    );
  });
});

test('a stay can start the day another one ends', () => {
  const booked = [{ checkIn: '2026-05-10', checkOut: '2026-05-13' }];

  expect(isNightBooked(booked, '2026-05-09')).toBe(false);
  expect(isNightBooked(booked, '2026-05-10')).toBe(true);
  expect(isNightBooked(booked, '2026-05-12')).toBe(true);
  expect(isNightBooked(booked, '2026-05-13')).toBe(false);

  expect(isStayAvailable(booked, '2026-05-08', '2026-05-10')).toBe(true);
  expect(isStayAvailable(booked, '2026-05-13', '2026-05-15')).toBe(true);
  expect(isStayAvailable(booked, '2026-05-12', '2026-05-15')).toBe(false);
  expect(isStayAvailable(booked, '2026-05-01', '2026-05-30')).toBe(false);
});

test('the discount is on the nights and not on the cleaning', () => {
  const stay = {
    pricePerNight: 1255,
    checkIn: '2026-05-01',
    checkOut: '2026-05-04',
  };

  expect(calculatePrice({ ...stay, isMember: false })).toEqual({
    nights: 3,
    subtotal: 3765,
    discount: 0,
    cleaningFee: 450,
    total: 4215,
  });
  expect(calculatePrice({ ...stay, isMember: true }).total).toBe(3838);
});

test('a search ignores empty fields and half a date range', () => {
  const parse = (search: string) => parseSearch(new URLSearchParams(search));

  expect(parse('region=&guests=2&unknown=1')).toEqual({ guests: '2' });
  expect(parse('checkIn=2026-05-01&checkOut=')).toEqual({});
  expect(parse('checkIn=2026-05-04&checkOut=2026-05-01')).toEqual({});

  expect(
    pickStay(
      parse('region=Lyngen&checkIn=2026-05-01&checkOut=2026-05-04&page=2'),
    ),
  ).toBe('?checkIn=2026-05-01&checkOut=2026-05-04');
});
