import {
  type GetBookingsResponse,
  type GetCabinsBySlugBookingsResponse,
  type GetCabinsBySlugResponse,
  type GetCabinsBySlugReviewsResponse,
  type GetCabinsResponse,
  type GetMembershipPlansResponse,
} from '../types/api-gen/types.gen.js';

export type CabinSearchResult = GetCabinsResponse;
export type CabinSummary = GetCabinsResponse['cabins'][0];
export type CabinDetails = GetCabinsBySlugResponse;
export type BookedRange = GetCabinsBySlugBookingsResponse[0];
export type Review = GetCabinsBySlugReviewsResponse[0];
export type Booking = GetBookingsResponse[0];
export type Plan = GetMembershipPlansResponse[0];
