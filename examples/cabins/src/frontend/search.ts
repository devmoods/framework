/** What can be searched for, in the URL of the search page and in the API. */
const SEARCH_FIELDS = [
  'region',
  'guests',
  'checkIn',
  'checkOut',
  'sort',
  'page',
] as const;

export type CabinSearch = Partial<
  Record<(typeof SEARCH_FIELDS)[number], string>
>;

/**
 * Reads the search from the URL. A form sends empty strings for empty
 * fields, and half a date range is no range.
 */
export function parseSearch(params: URLSearchParams): CabinSearch {
  const search: CabinSearch = {};

  for (const field of SEARCH_FIELDS) {
    const value = params.get(field);
    if (value) {
      search[field] = value;
    }
  }
  const { checkIn, checkOut } = search;
  if (!checkIn || !checkOut || checkIn >= checkOut) {
    delete search.checkIn;
    delete search.checkOut;
  }
  return search;
}

export function toSearchString(search: CabinSearch) {
  const params = new URLSearchParams(search);
  return params.size === 0 ? '' : `?${params}`;
}

/** The part of a search that matters on the page of one cabin. */
export function pickStay({ checkIn, checkOut, guests }: CabinSearch) {
  return toSearchString({
    ...(checkIn && { checkIn }),
    ...(checkOut && { checkOut }),
    ...(guests && { guests }),
  });
}
