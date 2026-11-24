import { Card, LinkOverlay, Money } from '@devmoods/ui';
import { Link } from 'react-router';

import { CabinScene } from './CabinScene.js';
import { Stars } from './Stars.js';

import { type CabinSummary } from '../models.js';

export function CabinCard({
  cabin,
  search = '',
}: {
  cabin: CabinSummary;
  /** The dates that were searched for, to pass on to the cabin page. */
  search?: string;
}) {
  return (
    <Card
      className="cabin-card"
      media={
        <CabinScene
          seed={cabin.slug}
          altitude={cabin.altitude}
          className="cabin-scene"
        />
      }
      eyebrow={`${cabin.region}, ${cabin.altitude} m`}
      title={
        <LinkOverlay as={Link} to={`/cabins/${cabin.slug}${search}`}>
          {cabin.name}
        </LinkOverlay>
      }
      description={cabin.summary}
      actions={
        <div className="cabin-card-facts">
          <span>
            <strong>
              <Money value={cabin.pricePerNight} fractionDigits={0} />
            </strong>{' '}
            a night
          </span>
          <span>{cabin.guests} guests</span>
          <Stars rating={cabin.rating} count={cabin.reviewCount} />
        </div>
      }
    />
  );
}

export function CabinGrid({
  cabins,
  search,
}: {
  cabins: CabinSummary[];
  search?: string;
}) {
  return (
    <ul className="cabin-grid">
      {cabins.map((cabin) => (
        <li key={cabin.id}>
          <CabinCard cabin={cabin} search={search} />
        </li>
      ))}
    </ul>
  );
}
