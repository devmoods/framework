import { escapePostgresIdentifier } from '@devmoods/express-extras';
import { type Table } from 'pg-structure';

const literal = "'(?:[^']|'')*'";
const literals = new RegExp(literal, 'g');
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

/** Only a list that makes up the whole check gives the form its choices. */
function parseCheckChoices(expression: string) {
  for (const regex of expressions) {
    const match = regex.exec(expression);
    if (match) {
      const [, column, values] = match;
      const choices = Array.from(values.matchAll(literals), ([text]) =>
        text.slice(1, -1).replaceAll("''", "'"),
      );
      return { column, choices };
    }
  }
  return null;
}

/** Keep the first matching check per column, including a list with ''. */
export function checkChoicesByColumn(table: Table) {
  const checks = table.checkConstraints;
  const choices = new Map<string, string[]>();
  if (checks.length === 0) {
    return choices;
  }

  const quoted = new Map<string, string>();

  for (const { name } of table.columns) {
    quoted.set(escapePostgresIdentifier(name), name);
  }

  for (const { expression } of checks) {
    const parsed = parseCheckChoices(expression);
    if (!parsed) {
      continue;
    }

    // pg_get_constraintdef() can give a bare name or a quoted one.
    for (const name of [parsed.column, quoted.get(parsed.column)]) {
      if (name !== undefined && table.columns.has(name) && !choices.has(name)) {
        choices.set(name, parsed.choices);
      }
    }
  }

  return choices;
}
