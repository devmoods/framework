import { Button } from '@devmoods/ui';
import { Link, useLoaderData, type LoaderFunctionArgs } from 'react-router';

import { CabinGrid } from '../components/CabinCard.js';
import { CabinScene } from '../components/CabinScene.js';
import { SearchForm } from '../components/SearchForm.js';
import { Seo } from '../components/Seo.js';
import { load } from '../fetch.js';
import { type CabinSearchResult } from '../models.js';

export async function homeLoader({ request }: LoaderFunctionArgs) {
  const [regions, { cabins }] = await Promise.all([
    load<string[]>(request, '/cabins/regions'),
    load<CabinSearchResult>(request, '/cabins?sort=recommended'),
  ]);
  return { regions, cabins: cabins.slice(0, 6) };
}

export function HomePage() {
  const { regions, cabins } = useLoaderData<typeof homeLoader>();

  return (
    <>
      <Seo
        title="Varde: book a cabin in the mountains"
        description="Find and book cabins in the Norwegian mountains, from stone huts to fishermen’s cabins."
      />
      <section className="hero">
        <CabinScene isWide seed="botn" altitude={900} className="hero-scene" />
        <div className="hero-content">
          <h1>Somewhere to hang your wet socks</h1>
          <p>
            Cabins in the Norwegian mountains. Some have a hot tub, some have an
            outhouse, all have a view.
          </p>
        </div>
      </section>
      <SearchForm regions={regions} />

      <section aria-labelledby="favourites">
        <div className="section-heading">
          <h2 id="favourites">What guests like best</h2>
          <Link to="/cabins">All cabins</Link>
        </div>
        <CabinGrid cabins={cabins} />
      </section>

      <section aria-labelledby="regions">
        <h2 id="regions">Where do you want to wake up?</h2>
        <ul className="region-list">
          {regions.map((region) => (
            <li key={region}>
              <Button
                as={Link}
                variant="outlined"
                to={`/cabins?${new URLSearchParams({ region })}`}
              >
                {region}
              </Button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
