import { Avatar, Button, EmptyState, LinkOverlay } from '@devmoods/ui';
import { useState } from 'react';
import { HiOutlinePlus } from 'react-icons/hi2';
import { Link, useNavigate } from 'react-router';

import { type Trip } from '../../api/trips.js';
import { formatDays } from '../../shared/days.js';
import { Contours } from '../components/Contours.js';
import { LoginBanner } from '../components/LoginBanner.js';
import { TripFormModal } from '../components/TripForm.js';
import { useIsOnline } from '../hooks.js';
import { useUser } from '../session.js';
import { useLocalTrip } from '../sync.js';
import { templates } from '../templates.js';
import { createTrip, useTrips } from '../trips.js';

export function TripsPage() {
  const user = useUser()!;
  const trips = useTrips();
  const isOnline = useIsOnline();
  const navigate = useNavigate();
  const [isCreating, setIsCreating] = useState(false);

  return (
    <main className="page">
      <header className="page-header">
        <h1>Trips</h1>
        <Link to="/profile" aria-label="You">
          <Avatar name={user.name} size={36} aria-hidden />
        </Link>
      </header>
      <LoginBanner />
      {!isOnline && (
        <p className="dmk-text-muted" role="status">
          You are offline. You can do everything here, except inviting others.
        </p>
      )}

      {trips.length === 0 ? (
        <EmptyState
          title="Where do you want to go?"
          description="Make a trip, and invite the others when you are online."
          actions={
            <Button onClick={() => setIsCreating(true)}>New trip</Button>
          }
        />
      ) : (
        <>
          <ul className="trips">
            {trips.map((trip) => (
              <TripCard key={trip.id} trip={trip} />
            ))}
          </ul>
          <Button onClick={() => setIsCreating(true)}>
            <HiOutlinePlus aria-hidden /> New trip
          </Button>
        </>
      )}

      {isCreating && (
        <TripFormModal
          withTemplate
          title="New trip"
          onDismiss={() => setIsCreating(false)}
          onSubmit={async (values, templateId) => {
            const { items } = templates.find(({ id }) => id === templateId)!;
            const tripId = await createTrip({ ...values, items });
            await navigate(`/trips/${tripId}`);
          }}
        />
      )}
    </main>
  );
}

function TripCard({ trip }: { trip: Trip }) {
  const row = useLocalTrip(trip.id);
  return (
    <li className="trip-card">
      <Contours seed={trip.id} />
      <h2>
        <LinkOverlay as={Link} to={`/trips/${trip.id}`}>
          {row?.name ?? trip.name}
        </LinkOverlay>
      </h2>
      <p>
        {[row?.destination, row && formatDays(row.startsOn, row.endsOn)]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <p className="trip-card-people">
        {trip.members.map((member) => member.name).join(', ')}
      </p>
    </li>
  );
}
