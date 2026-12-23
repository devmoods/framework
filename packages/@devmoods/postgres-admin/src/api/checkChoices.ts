import { escapePostgresIdentifier } from '@devmoods/express-extras';

const literal = "'(?:[^']|'')*'";
const list = (type: string) =>
  `ARRAY\\[(${literal}::${type}(?:, ${literal}::${type})*)\\]`;

/** How Postgres writes `check (x in ('a', 'b'))` for each text type. */
const expressions = [
  new RegExp(`^CHECK \\(\\((.+?) = ANY \\(${list('text')}\\)\\)\\)$`),
  new RegExp(`^CHECK \\(\\((.+?) = ANY \\(${list('bpchar')}\\)\\)\\)$`),
  new RegExp(
    `^CHECK \\(\\(\\((.+?)\\)::text = ANY \\(\\(${list('character varying')}\\)::text\\[\\]\\)\\)\\)$`,
  ),
];

/**
 * The choices in `check (column in ('a', 'b'))`, read from the text of
 * `pg_get_constraintdef()`. All other checks give null, also when the list is
 * only a part of the check, so no value the column can have is left out.
 */
export function parseCheckChoices(
  expression: string,
  columnName: string,
): string[] | null {
  for (const regex of expressions) {
    const [, column, choices] = regex.exec(expression) ?? [];

    if (
      column === columnName ||
      column === escapePostgresIdentifier(columnName)
    ) {
      return Array.from(choices.matchAll(new RegExp(literal, 'g')), ([text]) =>
        text.slice(1, -1).replaceAll("''", "'"),
      );
    }
  }

  return null;
}
