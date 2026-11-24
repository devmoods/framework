/**
 * The fields of `after` that are not the same in `before`. An update should
 * only have these, so it does not undo what others did to the other fields.
 */
export function pickChanged<T extends object>(
  before: Readonly<Record<keyof T, unknown>>,
  after: T,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(before[key as keyof T]),
    ),
  ) as Partial<T>;
}
