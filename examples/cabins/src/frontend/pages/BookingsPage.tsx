import {
  Badge,
  Button,
  EmptyState,
  LinkOverlay,
  ListGroup,
  ListGroupItem,
  Money,
} from '@devmoods/ui';
import { Link, useLoaderData, type LoaderFunctionArgs } from 'react-router';

import { formatDateRange } from '../../shared/dates.js';
import { Seo } from '../components/Seo.js';
import { load } from '../fetch.js';
import { type Booking } from '../models.js';

export async function bookingsLoader({ request }: LoaderFunctionArgs) {
  return { bookings: await load<Booking[]>(request, '/bookings') };
}

export function BookingsPage() {
  const { bookings } = useLoaderData<typeof bookingsLoader>();
  const coming = bookings.filter((booking) => booking.canCancel).reverse();
  const others = bookings.filter((booking) => !booking.canCancel);

  return (
    <>
      <Seo title="My stays" noIndex />
      <h1>My stays</h1>
      {bookings.length === 0 && (
        <EmptyState
          title="No stays yet"
          description="When you book a cabin, you find it here."
          actions={
            <Button as={Link} to="/cabins">
              Find a cabin
            </Button>
          }
        />
      )}
      {coming.length > 0 && (
        <section aria-labelledby="coming">
          <h2 id="coming">Coming up</h2>
          <BookingList bookings={coming} />
        </section>
      )}
      {others.length > 0 && (
        <section aria-labelledby="others">
          <h2 id="others">Earlier and cancelled</h2>
          <BookingList bookings={others} />
        </section>
      )}
    </>
  );
}

function BookingList({ bookings }: { bookings: Booking[] }) {
  return (
    <ListGroup>
      {bookings.map((booking) => (
        <ListGroupItem
          key={booking.id}
          title={
            <LinkOverlay as={Link} to={`/bookings/${booking.id}`}>
              {booking.cabin.name}
            </LinkOverlay>
          }
          description={`${formatDateRange(booking.checkIn, booking.checkOut)}, ${booking.cabin.region}`}
          end={
            booking.status === 'cancelled' ? (
              <Badge pill uppercase={false}>
                Cancelled
              </Badge>
            ) : booking.canReview ? (
              <Badge pill uppercase={false} intent="success">
                Write a review
              </Badge>
            ) : (
              <Money value={booking.totalPrice} fractionDigits={0} />
            )
          }
        />
      ))}
    </ListGroup>
  );
}
