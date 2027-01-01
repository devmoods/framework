import { HttpError } from '@devmoods/fetch';
import {
  Alert,
  Button,
  Counter,
  DateRangeCalendar,
  DescriptionItem,
  DescriptionList,
  Money,
  Stack,
  type DateRange,
} from '@devmoods/ui';
import { useMemo, useState } from 'react';
import {
  Link,
  useNavigate,
  useRevalidator,
  useSearchParams,
} from 'react-router';

import { isNightBooked, isStayAvailable } from '../../shared/availability.js';
import { formatDateRange, fromLocalDate } from '../../shared/dates.js';
import { calculatePrice } from '../../shared/pricing.js';
import { useCurrentUser } from '../auth/AuthContext.js';
import { fetch, getErrorMessage } from '../fetch.js';
import {
  type BookedRange,
  type Booking,
  type CabinDetails,
} from '../models.js';
import { showSavedBooking } from '../savedBooking.js';
import { parseSearch, pickStay } from '../search.js';

const toLocalDate = (date: string) => new Date(`${date}T00:00:00`);

/** The stay is kept in the URL, so it survives login and can be shared. */
function useStay(cabin: CabinDetails) {
  const [searchParams] = useSearchParams();
  const search = parseSearch(searchParams);
  const [range, setRange] = useState<DateRange | null>(
    search.checkIn && search.checkOut
      ? {
          start: toLocalDate(search.checkIn),
          end: toLocalDate(search.checkOut),
        }
      : null,
  );
  const [guests, setGuests] = useState(
    Math.min(Number(search.guests) || 2, cabin.guests),
  );
  const checkIn = range?.start ? fromLocalDate(range.start) : undefined;
  const checkOut = range?.end ? fromLocalDate(range.end) : undefined;

  return { range, setRange, guests, setGuests, checkIn, checkOut };
}

export function BookingPanel({
  cabin,
  bookedRanges,
}: {
  cabin: CabinDetails;
  bookedRanges: BookedRange[];
}) {
  const currentUser = useCurrentUser();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const { range, setRange, guests, setGuests, checkIn, checkOut } =
    useStay(cabin);
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isComplete = checkIn && checkOut && checkIn < checkOut;
  const isAvailable =
    isComplete && isStayAvailable(bookedRanges, checkIn, checkOut);

  // The calendar compares whole local days. Changing guests on the same
  // day need not check every night in the calendar again.
  const minDay = new Date().setHours(0, 0, 0, 0);
  const calendar = useMemo(() => {
    const isDateDisabled = (date: Date) => {
      const day = fromLocalDate(date);
      if (checkIn && !checkOut && day > checkIn) {
        // Picking when to leave: no booked nights on the way there
        return !isStayAvailable(bookedRanges, checkIn, day);
      }
      return isNightBooked(bookedRanges, day);
    };

    return (
      <DateRangeCalendar
        aria-label="Pick your dates"
        value={range}
        onChange={setRange}
        minDate={new Date(minDay)}
        isDateDisabled={isDateDisabled}
      />
    );
  }, [bookedRanges, checkIn, checkOut, minDay, range, setRange]);

  const book = async () => {
    setIsPending(true);
    setError(null);
    try {
      const response = await fetch<Booking>('/bookings', {
        method: 'POST',
        body: JSON.stringify({ slug: cabin.slug, checkIn, checkOut, guests }),
      });
      const booking = response.jsonData!;
      await showSavedBooking(booking, () =>
        navigate(`/bookings/${booking.id}?new`),
      );
    } catch (bookingError) {
      setError(getErrorMessage(bookingError));
      if (
        bookingError instanceof HttpError &&
        bookingError.response.status === 409
      ) {
        // Somebody was faster. Show the calendar as it is now.
        await revalidator.revalidate();
      }
    } finally {
      setIsPending(false);
    }
  };

  const loginSearch = new URLSearchParams({
    next: `/cabins/${cabin.slug}${pickStay({ checkIn, checkOut, guests: String(guests) })}`,
  });

  return (
    <section className="booking-panel" aria-labelledby="booking-heading">
      <h2 id="booking-heading">
        <Money value={cabin.pricePerNight} fractionDigits={0} />{' '}
        <small>a night</small>
      </h2>
      <Stack spacing="m">
        {calendar}
        <Stack horizontal alignItems="center" justifyContent="space-between">
          <label htmlFor="guests">Guests</label>
          <Counter
            id="guests"
            min={1}
            max={cabin.guests}
            value={guests}
            onChange={(event) => setGuests(Number(event.target.value))}
          />
        </Stack>

        {isComplete && !isAvailable && (
          <Alert intent="warning" title="Not available">
            Some of these nights are taken.
          </Alert>
        )}
        {error && <Alert intent="error" title={error} />}

        {isComplete && isAvailable ? (
          <Price
            cabin={cabin}
            checkIn={checkIn}
            checkOut={checkOut}
            isMember={currentUser?.isMember ?? false}
          />
        ) : (
          <p className="dmk-text-muted">
            Pick the day you arrive and the day you leave.
          </p>
        )}

        {currentUser ? (
          <Button
            size="l"
            disabled={!isAvailable}
            isPending={isPending}
            onClick={() => void book()}
          >
            Book
          </Button>
        ) : (
          <Button size="l" as={Link} to={`/auth/login?${loginSearch}`}>
            Log in to book
          </Button>
        )}
        <small className="dmk-text-muted">
          You pay at the cabin. Cancel for free until the day you arrive.
        </small>
      </Stack>
    </section>
  );
}

function Price({
  cabin,
  checkIn,
  checkOut,
  isMember,
}: {
  cabin: CabinDetails;
  checkIn: string;
  checkOut: string;
  isMember: boolean;
}) {
  const price = calculatePrice({
    pricePerNight: cabin.pricePerNight,
    checkIn,
    checkOut,
    isMember,
  });

  return (
    <Stack spacing="s">
      <strong>{formatDateRange(checkIn, checkOut)}</strong>
      <DescriptionList alignValues="end">
        <DescriptionItem
          label={`${price.nights} ${price.nights === 1 ? 'night' : 'nights'}`}
        >
          <Money value={price.subtotal} fractionDigits={0} />
        </DescriptionItem>
        {price.discount > 0 && (
          <DescriptionItem label="Member discount">
            <Money value={-price.discount} fractionDigits={0} />
          </DescriptionItem>
        )}
        <DescriptionItem label="Cleaning">
          <Money value={price.cleaningFee} fractionDigits={0} />
        </DescriptionItem>
        <DescriptionItem label={<strong>Total</strong>}>
          <strong>
            <Money value={price.total} fractionDigits={0} />
          </strong>
        </DescriptionItem>
      </DescriptionList>
    </Stack>
  );
}
