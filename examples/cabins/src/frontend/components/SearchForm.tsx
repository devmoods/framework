import { Button, Input, Select } from '@devmoods/ui';
import { Form } from 'react-router';

import { type CabinSearch } from '../search.js';

/** A plain GET form, so it also works before (or without) JavaScript. */
export function SearchForm({
  regions,
  search = {},
}: {
  regions: string[];
  search?: CabinSearch;
}) {
  return (
    <Form
      // Start over when the search in the URL changes, e.g. on back
      key={JSON.stringify(search)}
      action="/cabins"
      className="search-form"
      role="search"
      aria-label="Find a cabin"
    >
      <Select name="region" label="Where" defaultValue={search.region ?? ''}>
        <option value="">Anywhere</option>
        {regions.map((region) => (
          <option key={region}>{region}</option>
        ))}
      </Select>
      <Input
        type="date"
        name="checkIn"
        label="Check in"
        defaultValue={search.checkIn}
      />
      <Input
        type="date"
        name="checkOut"
        label="Check out"
        defaultValue={search.checkOut}
      />
      <Select name="guests" label="Guests" defaultValue={search.guests ?? ''}>
        <option value="">Any</option>
        {[1, 2, 3, 4, 5, 6, 8, 10, 12].map((count) => (
          <option key={count} value={count}>
            {count}
          </option>
        ))}
      </Select>
      {search.sort && <input type="hidden" name="sort" value={search.sort} />}
      <Button type="submit">Search</Button>
    </Form>
  );
}
