import { useRows, useSyncStatus } from '@devmoods/sync-engine/react';
import { Button, EmptyState } from '@devmoods/ui';
import {
  HiOutlineBanknotes,
  HiOutlineCalendarDays,
  HiOutlineCheckCircle,
  HiOutlineChevronLeft,
  HiOutlineUsers,
} from 'react-icons/hi2';
import { Link, NavLink, Outlet, useParams } from 'react-router';

import { formatDays } from '../../shared/days.js';
import { Contours } from '../components/Contours.js';
import { LoginBanner } from '../components/LoginBanner.js';
import { SyncBadge } from '../components/SyncBadge.js';
import { type TripContext } from '../hooks.js';
import { useStore } from '../store.js';
import { sync } from '../sync.js';
import { trips } from '../trips.js';

const tabs = [
  { to: '.', label: 'Pack', Icon: HiOutlineCheckCircle },
  { to: 'plan', label: 'Plan', Icon: HiOutlineCalendarDays },
  { to: 'expenses', label: 'Money', Icon: HiOutlineBanknotes },
  { to: 'people', label: 'People', Icon: HiOutlineUsers },
];

export function TripLayout() {
  const { tripId = '' } = useParams<'tripId'>();
  const trip = useStore(trips).find(({ id }) => id === tripId);
  // While this is mounted, the trip is kept in sync
  const row = useRows(sync, tripId, 'trips').find(({ id }) => id === tripId);

  // Without `trip` the user is not on it any more, and then the rows on this
  // device are nothing to go on.
  if (!row || !trip) {
    return <MissingTrip tripId={tripId} isMember={!!trip} />;
  }

  const context: TripContext = {
    tripId,
    row,
    role: trip.role,
    members: trip.members,
  };

  return (
    <div className="trip">
      <header className="trip-header">
        <Contours seed={tripId} />
        <div className="trip-header-row">
          <Link to="/" aria-label="My trips" className="back">
            <HiOutlineChevronLeft aria-hidden />
          </Link>
          <SyncBadge tripId={tripId} />
        </div>
        <h1>{row.name}</h1>
        <p>
          {[row.destination, formatDays(row.startsOn, row.endsOn)]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </header>
      <nav className="tabs" aria-label="Trip">
        {tabs.map(({ to, label, Icon }) => (
          <NavLink key={to} to={to} end>
            <Icon aria-hidden />
            {label}
          </NavLink>
        ))}
      </nav>
      <main className="trip-main">
        <LoginBanner />
        <Outlet context={context} />
      </main>
    </div>
  );
}

// Once the trip is visible, only SyncBadge needs to follow its sync status.
function MissingTrip({
  tripId,
  isMember,
}: {
  tripId: string;
  isMember: boolean;
}) {
  const { pulled, loaded, pending } = useSyncStatus(sync, tripId);

  if (!loaded) {
    // Read from IndexedDB right after the first render
    return <main className="page" />;
  }

  // A trip made and deleted offline has pending edits even before its first pull.
  const waiting = isMember && !pulled && pending === 0;
  return (
    <main className="page">
      {waiting ? (
        <p role="status">
          Getting the trip. It is not on this device yet, so you need to be
          online.
        </p>
      ) : (
        <EmptyState
          title="There is no trip here"
          description="It is deleted, or you are not on it any more."
          actions={
            <Button as={Link} to="/">
              My trips
            </Button>
          }
        />
      )}
    </main>
  );
}
