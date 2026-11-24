import {
  Badge,
  DescriptionItem,
  DescriptionList,
  EmptyState,
  Stack,
} from '@devmoods/ui';
import {
  useLoaderData,
  useRevalidator,
  type LoaderFunctionArgs,
} from 'react-router';

import { formatDate } from '../../shared/dates.js';
import { BookingPanel } from '../components/BookingPanel.js';
import { CabinScene } from '../components/CabinScene.js';
import { Seo } from '../components/Seo.js';
import { Stars } from '../components/Stars.js';
import { load } from '../fetch.js';
import { type BookedRange, type CabinDetails, type Review } from '../models.js';
import { useEventSource } from '../useEventSource.js';

export async function cabinLoader({ request, params }: LoaderFunctionArgs) {
  const path = `/cabins/${encodeURIComponent(params.slug!)}`;
  const [cabin, bookedRanges, reviews] = await Promise.all([
    load<CabinDetails>(request, path),
    load<BookedRange[]>(request, `${path}/bookings`),
    load<Review[]>(request, `${path}/reviews`),
  ]);
  return { cabin, bookedRanges, reviews };
}

export function CabinPage() {
  const { cabin, bookedRanges, reviews } = useLoaderData<typeof cabinLoader>();
  const revalidator = useRevalidator();

  // Somebody booked, cancelled or reviewed this cabin
  useEventSource(`/api/v1/updates/${encodeURIComponent(cabin.slug)}`, () => {
    void revalidator.revalidate();
  });

  return (
    <article className="cabin-page">
      <Seo
        title={`${cabin.name}, ${cabin.region}`}
        description={cabin.summary}
      />
      <CabinScene
        isWide
        seed={cabin.slug}
        altitude={cabin.altitude}
        className="cabin-page-scene"
      />
      <div className="cabin-page-columns">
        <Stack spacing="l">
          <header>
            <p className="eyebrow">{cabin.region}</p>
            <h1>{cabin.name}</h1>
            <p className="lead">{cabin.summary}</p>
            <Stars rating={cabin.rating} count={cabin.reviewCount} />
          </header>

          <DescriptionList divided>
            <DescriptionItem label="Guests">{cabin.guests}</DescriptionItem>
            <DescriptionItem label="Bedrooms">{cabin.bedrooms}</DescriptionItem>
            <DescriptionItem label="Altitude">
              {cabin.altitude} metres
            </DescriptionItem>
          </DescriptionList>

          <div className="prose">
            {cabin.description.split('\n\n').map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>

          <ul className="amenities" aria-label="What you find there">
            {cabin.amenities.map((amenity) => (
              <li key={amenity}>
                <Badge pill uppercase={false}>
                  {amenity}
                </Badge>
              </li>
            ))}
          </ul>

          <section aria-labelledby="reviews">
            <h2 id="reviews">From the guest book</h2>
            {reviews.length === 0 ? (
              <EmptyState
                size="s"
                title="Nobody has written anything yet"
                description="Guests can write here after their stay."
              />
            ) : (
              <ul className="reviews">
                {reviews.map((review) => (
                  <li key={review.id}>
                    <h3>{review.title}</h3>
                    <p>{review.content}</p>
                    <p className="dmk-text-muted">
                      <Stars rating={review.rating} /> {review.author},{' '}
                      <time dateTime={review.createdAt}>
                        {formatDate(review.createdAt)}
                      </time>
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </Stack>

        <BookingPanel
          // Start over with the dates when going to another cabin
          key={cabin.id}
          cabin={cabin}
          bookedRanges={bookedRanges}
        />
      </div>
    </article>
  );
}
