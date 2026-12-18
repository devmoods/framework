import { Button, EmptyState } from '@devmoods/ui';
import { Link, useLoaderData, type LoaderFunctionArgs } from 'react-router';

import { CabinGrid } from '../components/CabinCard.js';
import { SearchForm } from '../components/SearchForm.js';
import { Seo } from '../components/Seo.js';
import { load } from '../fetch.js';
import { type CabinSearchResult } from '../models.js';
import {
  parseSearch,
  pickStay,
  toSearchString,
  type CabinSearch,
} from '../search.js';

export async function cabinsLoader({ request }: LoaderFunctionArgs) {
  const search = parseSearch(new URL(request.url).searchParams);
  const [regions, result] = await Promise.all([
    load<string[]>(request, '/cabins/regions'),
    load<CabinSearchResult>(request, `/cabins${toSearchString(search)}`),
  ]);
  return { search, regions, result };
}

const sortLabels = {
  recommended: 'Best rated',
  price: 'Lowest price',
  altitude: 'Highest up',
};

export function CabinsPage() {
  const { search, regions, result } = useLoaderData<typeof cabinsLoader>();
  const { cabins, total, page, pageSize } = result;
  const title = search.region ? `Cabins in ${search.region}` : 'All cabins';
  const { page: _, sort, ...filters } = search;

  return (
    <>
      <Seo
        title={title}
        description={`${title}. See prices and free dates, and book online.`}
      />
      <h1>{title}</h1>
      <SearchForm regions={regions} search={search} />

      <div className="section-heading">
        <p role="status">
          {total} {total === 1 ? 'cabin' : 'cabins'}
          {search.checkIn && ' free on your dates'}
        </p>
        <nav className="sort-links" aria-label="Sort">
          {Object.entries(sortLabels).map(([key, label]) => (
            <Link
              key={key}
              to={`/cabins${toSearchString({ ...filters, sort: key })}`}
              aria-current={
                (sort ?? 'recommended') === key ? 'true' : undefined
              }
            >
              {label}
            </Link>
          ))}
        </nav>
      </div>

      {cabins.length === 0 ? (
        <EmptyState
          title="No cabins found"
          description="Try other dates, fewer guests or another place."
          actions={
            <Button as={Link} to="/cabins">
              Show all cabins
            </Button>
          }
        />
      ) : (
        <CabinGrid
          cabins={cabins}
          search={pickStay(search)}
          // Right under the h1 of the page
          titleAs="h2"
        />
      )}

      <Pagination
        search={search}
        page={page}
        pageCount={Math.ceil(total / pageSize)}
      />
    </>
  );
}

function Pagination({
  search,
  page,
  pageCount,
}: {
  search: CabinSearch;
  page: number;
  pageCount: number;
}) {
  if (pageCount < 2) {
    return null;
  }
  const linkTo = (target: number) =>
    `/cabins${toSearchString({ ...search, page: String(target) })}`;

  return (
    <nav className="pagination" aria-label="Pages">
      {page > 1 && (
        <Button as={Link} variant="outlined" rel="prev" to={linkTo(page - 1)}>
          Previous
        </Button>
      )}
      <span>
        Page {page} of {pageCount}
      </span>
      {page < pageCount && (
        <Button as={Link} variant="outlined" rel="next" to={linkTo(page + 1)}>
          Next
        </Button>
      )}
    </nav>
  );
}
