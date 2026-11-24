import { type } from 'arktype';

import { isIsoDate } from '../shared/dates.js';

export const isoDate = type('string').narrow(
  (value, ctx) => isIsoDate(value) || ctx.mustBe('a date like 2026-07-01'),
);

export const cabinSummary = type({
  id: 'string',
  slug: 'string',
  name: 'string',
  region: 'string',
  summary: 'string',
  guests: 'number',
  bedrooms: 'number',
  altitude: 'number',
  pricePerNight: 'number',
  rating: 'number | null',
  reviewCount: 'number',
});

export const cabinDetails = cabinSummary.and(
  type({
    description: 'string',
    amenities: 'string[]',
  }),
);

export const cabinSearchResult = type({
  cabins: cabinSummary.array(),
  total: 'number',
  page: 'number',
  pageSize: 'number',
});

export const bookedRange = type({
  checkIn: 'string',
  checkOut: 'string',
});

export const review = type({
  id: 'string',
  rating: 'number',
  title: 'string',
  content: 'string',
  author: 'string',
  createdAt: 'string',
});

export const booking = type({
  id: 'string',
  checkIn: 'string',
  checkOut: 'string',
  guests: 'number',
  totalPrice: 'number',
  status: "'confirmed' | 'cancelled'",
  cabin: {
    slug: 'string',
    name: 'string',
    region: 'string',
  },
  canCancel: 'boolean',
  canReview: 'boolean',
});

export type CabinSummary = typeof cabinSummary.infer;
export type CabinDetails = typeof cabinDetails.infer;
export type BookedRange = typeof bookedRange.infer;
export type Review = typeof review.infer;
export type Booking = typeof booking.infer;
