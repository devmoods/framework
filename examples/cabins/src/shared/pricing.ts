import { countNights } from './dates.js';

export const CLEANING_FEE = 450;

export const MEMBER_DISCOUNT = 0.1;

export interface PriceInput {
  pricePerNight: number;
  checkIn: string;
  checkOut: string;
  isMember: boolean;
}

/**
 * The price of a stay in whole kroner. The client shows it, and the server
 * calculates it again when the cabin is booked.
 */
export function calculatePrice({
  pricePerNight,
  checkIn,
  checkOut,
  isMember,
}: PriceInput) {
  const nights = countNights(checkIn, checkOut);
  const subtotal = pricePerNight * nights;
  const discount = isMember ? Math.round(subtotal * MEMBER_DISCOUNT) : 0;
  return {
    nights,
    subtotal,
    discount,
    cleaningFee: CLEANING_FEE,
    total: subtotal - discount + CLEANING_FEE,
  };
}
