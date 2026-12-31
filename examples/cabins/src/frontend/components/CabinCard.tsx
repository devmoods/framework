import {
  Card,
  type CardProps,
  isDeepEqual,
  LinkOverlay,
  Money,
} from '@devmoods/ui';
import { memo } from 'react';
import { Link } from 'react-router';

import { CabinScene } from './CabinScene.js';
import { Stars } from './Stars.js';

import { type CabinSummary } from '../models.js';

// Each search returns fresh objects, even when only the order changed.
export const CabinCard = memo(function CabinCard({
  cabin,
  search = '',
  titleAs,
}: {
  cabin: CabinSummary;
  /** The dates that were searched for, to pass on to the cabin page. */
  search?: string;
  /** The heading level that fits the page. Defaults to `h3`. */
  titleAs?: CardProps['titleAs'];
}) {
  return (
    <Card
      className="cabin-card"
      titleAs={titleAs}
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
}, isDeepEqual);

export function CabinGrid({
  cabins,
  search,
  titleAs,
}: {
  cabins: CabinSummary[];
  search?: string;
  titleAs?: CardProps['titleAs'];
}) {
  return (
    <ul className="cabin-grid">
      {cabins.map((cabin) => (
        <li key={cabin.id}>
          <CabinCard cabin={cabin} search={search} titleAs={titleAs} />
        </li>
      ))}
    </ul>
  );
}
