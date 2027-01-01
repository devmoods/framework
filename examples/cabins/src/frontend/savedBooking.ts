import { type Booking } from './models.js';

let savedBooking: Booking | undefined;

/**
 * Show a booking the API just answered with. While `show` opens or reloads
 * the booking page, its loader uses `booking` and does not ask the API for it
 * once more. Later visits ask the API as before.
 *
 * Only call it in the browser: on the server, all visitors share this module.
 */
export async function showSavedBooking(
  booking: Booking,
  show: () => void | Promise<void>,
) {
  savedBooking = booking;
  try {
    await show();
  } finally {
    savedBooking = undefined;
  }
}

/** The booking `showSavedBooking()` is showing now, if it has this ID. */
export function getSavedBooking(id: string | undefined) {
  return savedBooking?.id === id ? savedBooking : undefined;
}
