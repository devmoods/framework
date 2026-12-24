import { config } from '@devmoods/config';
import {
  type AuthPasswordChangedMetadata,
  type SendEmailOptions,
} from '@devmoods/express-extras';

import { type Booking } from './schemas.js';

import { formatDateRange } from '../shared/dates.js';

interface Recipient {
  name: string;
  email: string;
}

function createEmail(
  user: Recipient,
  subject: string,
  body: string,
): SendEmailOptions {
  return {
    to: user.email,
    subject,
    message: `Hi ${user.name}!\n\n${body.trim()}\n\nVarde\n${config.PUBLIC_URL}\n`,
  };
}

export function bookingConfirmedEmail(user: Recipient, booking: Booking) {
  return createEmail(
    user,
    `${booking.cabin.name} is yours ${formatDateRange(booking.checkIn, booking.checkOut)}`,
    `
Your stay is booked.

Cabin: ${booking.cabin.name}, ${booking.cabin.region}
Dates: ${formatDateRange(booking.checkIn, booking.checkOut)}
Guests: ${booking.guests}
Price: ${booking.totalPrice} kr, paid at the cabin

See or cancel the booking:
${config.PUBLIC_URL}/bookings/${booking.id}
`,
  );
}

export function bookingCancelledEmail(user: Recipient, booking: Booking) {
  return createEmail(
    user,
    `Cancelled: ${booking.cabin.name}`,
    `
Your stay at ${booking.cabin.name}, ${formatDateRange(booking.checkIn, booking.checkOut)}, is cancelled.
You pay nothing.
`,
  );
}

export function bookingReminderEmail({
  email,
  userName,
  cabinName,
  id,
  checkIn,
  checkOut,
}: {
  id: string;
  email: string;
  userName: string;
  cabinName: string;
  checkIn: string;
  checkOut: string;
}) {
  return createEmail(
    { email, name: userName },
    `Tomorrow: ${cabinName}`,
    `
Your stay at ${cabinName} starts tomorrow (${formatDateRange(checkIn, checkOut)}).
Remember sheets, matches and food.

${config.PUBLIC_URL}/bookings/${id}
`,
  );
}

export function verifyEmailEmail(user: Recipient, token: string) {
  return createEmail(
    user,
    'Verify your email',
    `
Somebody made an account with this address. If it was you, verify it here:
${config.PUBLIC_URL}/verify/email?token=${encodeURIComponent(token)}

The link expires in 1 hour. If it was not you, you can ignore this.
`,
  );
}

export function resetPasswordEmail(user: Recipient, temporaryToken: string) {
  return createEmail(
    user,
    'Reset your password',
    `
Follow this link to pick a new password:
${config.PUBLIC_URL}/auth/forgot/${temporaryToken}

The link expires in 1 hour. If you did not ask for this, you can ignore it.
`,
  );
}

export function passwordChangedEmail(
  user: Recipient,
  metadata: AuthPasswordChangedMetadata,
) {
  return createEmail(
    user,
    'Your password was changed',
    `
IP: ${metadata.ip}
User agent: ${metadata.userAgent}

If this was not you, reset your password right away:
${config.PUBLIC_URL}/auth/forgot
`,
  );
}

export function loginEmail(
  user: Recipient,
  {
    challengeId,
    temporaryToken,
    otp,
    next,
  }: {
    challengeId: string;
    temporaryToken: string;
    otp: string;
    next: string;
  },
) {
  const search = new URLSearchParams({ next });
  return createEmail(
    user,
    `${otp} is your login code`,
    `
Use this link to log in:
${config.PUBLIC_URL}/auth/magic-link/${temporaryToken}?${search}

Or open this page and enter the code ${otp}:
${config.PUBLIC_URL}/auth/magic-link/otp?challengeId=${challengeId}&${search}

The link expires in 1 hour, and the code in 5 minutes.
`,
  );
}
