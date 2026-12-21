import * as fc from 'fast-check';

import { joinStatements, sql, type SqlStatement } from '../sql.js';

const adversarialStringArb = fc.oneof(
  fc.string({ minLength: 0, maxLength: 40 }),
  fc.constantFrom(
    '',
    "'",
    '"',
    "'; DROP TABLE users; --",
    '"; DROP TABLE users; --',
    '$1',
    '$2 $10 $999',
    '-- comment\nSELECT 1',
    '/* block */',
    ';',
    '\0',
    'a\0b',
    '\\',
    "\\' OR '1'='1",
    '日本語 🔥 éàü',
    'NULL',
    'TRUE',
  ),
);

// Safe column key for spreadInsert/spreadUpdate (avoid __proto__ prototype quirks)
const columnNameArb = adversarialStringArb.filter(
  (s) =>
    s.length > 0 &&
    s !== '__proto__' &&
    s !== 'constructor' &&
    s !== 'prototype',
);

// Strip double-quoted identifiers and single-quoted literals (including E'...')
// in a single left-to-right pass so quotes inside one don't cross into the other.
function extractUnquotedPlaceholders(sqlText: string): string[] {
  const stripped = sqlText.replace(
    /"(?:""|[^"])*"|E'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'/g,
    ' ',
  );
  return stripped.match(/\$\d+/g) ?? [];
}

function assertPlaceholdersMatchValues(statement: SqlStatement) {
  const placeholders = extractUnquotedPlaceholders(statement.text);
  const expected = Array.from(
    { length: statement.values.length },
    (_, i) => `$${i + 1}`,
  );

  expect(placeholders).toEqual(expected);
}

// Reference computation directly from stringsAndValues (no caching, no <=10 split)
function computeReference(statement: SqlStatement): {
  text: string;
  values: unknown[];
} {
  let text = '';
  const values: unknown[] = [];

  for (const [str, val] of statement.stringsAndValues) {
    text += str;
    if (val !== undefined) {
      values.push(val);
      text += `$${values.length}`;
    }
  }
  return { text, values };
}

interface TreeResult {
  statement: SqlStatement;
  expectedValues: unknown[];
  sentinels: string[];
}

let sentinelCounter = 0;

function makeSentinelValue(
  raw: string,
  kind: 'string' | 'object' | 'array',
): { value: unknown; sentinel: string } {
  const sentinel = `__SENTINEL_${++sentinelCounter}__`;
  if (kind === 'string') {
    return { value: `${sentinel}${raw}`, sentinel };
  }
  if (kind === 'object') {
    return {
      value: { raw: true, name: `${sentinel}${raw}` },
      sentinel,
    };
  }
  return { value: [`${sentinel}${raw}`], sentinel };
}

const sqlTreeArb: fc.Arbitrary<TreeResult> = fc.letrec<{
  node: TreeResult;
}>((tie) => {
  const leafValue: fc.Arbitrary<TreeResult> = fc
    .tuple(
      adversarialStringArb,
      fc.constantFrom<
        'string' | 'object' | 'array' | 'null' | 'number' | 'boolean'
      >('string', 'object', 'array', 'null', 'number', 'boolean'),
      fc.integer({ min: -1000, max: 1000 }),
      fc.boolean(),
    )
    .map(([adv, kind, num, bool]) => {
      if (kind === 'null') {
        return {
          statement: sql`v = ${null}`,
          expectedValues: [null],
          sentinels: [],
        };
      }
      if (kind === 'number') {
        return {
          statement: sql`v = ${num}`,
          expectedValues: [num],
          sentinels: [],
        };
      }
      if (kind === 'boolean') {
        return {
          statement: sql`v = ${bool}`,
          expectedValues: [bool],
          sentinels: [],
        };
      }
      const { value, sentinel } = makeSentinelValue(adv, kind);
      return {
        statement: sql`v = ${value}`,
        expectedValues: [value],
        sentinels: [sentinel],
      };
    });

  const leafIdentifier: fc.Arbitrary<TreeResult> = adversarialStringArb.map(
    (name) => ({
      statement: sql`col = ${sql.identifier(name)}`,
      expectedValues: [],
      sentinels: [],
    }),
  );

  const leafLiteral: fc.Arbitrary<TreeResult> = fc
    .option(adversarialStringArb, { nil: null })
    .map((val) => ({
      statement: sql`lit = ${sql.literal(val)}`,
      expectedValues: [],
      sentinels: [],
    }));

  const leafSpreadUpdate: fc.Arbitrary<TreeResult> = fc
    .uniqueArray(columnNameArb, { minLength: 1, maxLength: 4 })
    .chain((cols) =>
      fc
        .tuple(
          ...cols.map((col) =>
            fc
              .tuple(
                fc.constantFrom<'val' | 'null' | 'undef' | 'missing'>(
                  'val',
                  'null',
                  'undef',
                  'missing',
                ),
                adversarialStringArb,
              )
              .map(([tag, adv]) => ({ col, tag, adv })),
          ),
        )
        .filter((entries) => entries.some((e) => e.tag !== 'undef')),
    )
    .map((entries) => {
      const data: Record<string, unknown> = Object.create(null);
      const expectedValues: unknown[] = [];
      const sentinels: string[] = [];

      for (const { col, tag, adv } of entries) {
        if (tag === 'undef') {
          data[col] = undefined;
        } else if (tag === 'null') {
          data[col] = null;
        } else {
          const { value, sentinel } = makeSentinelValue(adv, 'string');
          data[col] = value;
          sentinels.push(sentinel);
        }
      }
      for (const [, value] of Object.entries(data)) {
        if (value !== undefined && value !== null) {
          expectedValues.push(value);
        }
      }
      return {
        statement: sql`UPDATE t SET ${sql.spreadUpdate(data)}`,
        expectedValues,
        sentinels,
      };
    });

  const leafSpreadInsert: fc.Arbitrary<TreeResult> = fc
    .uniqueArray(columnNameArb, { minLength: 1, maxLength: 4 })
    .chain((cols) =>
      fc.array(
        fc.tuple(
          ...cols.map((col) =>
            fc
              .tuple(
                fc.constantFrom<'val' | 'null' | 'undef' | 'missing'>(
                  'val',
                  'null',
                  'undef',
                  'missing',
                ),
                adversarialStringArb,
              )
              .map(([tag, adv]) => ({ col, tag, adv })),
          ),
        ),
        { minLength: 1, maxLength: 3 },
      ),
    )
    .map((rowSpecs) => {
      const rows: Record<string, unknown>[] = [];
      const expectedValues: unknown[] = [];
      const sentinels: string[] = [];

      for (const spec of rowSpecs) {
        const row: Record<string, unknown> = Object.create(null);

        for (const { col, tag, adv } of spec) {
          if (tag === 'missing') {
            continue;
          }
          if (tag === 'undef') {
            row[col] = undefined;
          } else if (tag === 'null') {
            row[col] = null;
          } else {
            const { value, sentinel } = makeSentinelValue(adv, 'string');
            row[col] = value;
            sentinels.push(sentinel);
          }
        }
        rows.push(row);
      }
      // The columns are the keys of all the rows, in the order they show up
      const keyOrder = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      if (keyOrder.length === 0) {
        // No columns throws, so give the first row one
        rows[0][rowSpecs[0][0].col] = undefined;
      }
      for (const row of rows) {
        for (const key of keyOrder) {
          const value = row[key];
          if (value !== undefined && value !== null) {
            expectedValues.push(value);
          }
        }
      }
      return {
        statement: sql`INSERT INTO t ${sql.spreadInsert(rows)}`,
        expectedValues,
        sentinels,
      };
    });

  const nested: fc.Arbitrary<TreeResult> = fc
    .tuple(tie('node'), tie('node'))
    .map(([a, b]) => ({
      statement: sql`(${a.statement} AND ${b.statement})`,
      expectedValues: [...a.expectedValues, ...b.expectedValues],
      sentinels: [...a.sentinels, ...b.sentinels],
    }));

  const joined: fc.Arbitrary<TreeResult> = fc
    .tuple(
      fc.array(tie('node'), { minLength: 0, maxLength: 4 }),
      fc.constantFrom(', ', ' AND ', ' OR '),
    )
    .map(([children, sep]) => ({
      statement: joinStatements(
        children.map((c) => c.statement),
        sep,
      ),
      expectedValues: children.flatMap((c) => c.expectedValues),
      sentinels: children.flatMap((c) => c.sentinels),
    }));

  const appended: fc.Arbitrary<TreeResult> = fc
    .tuple(tie('node'), tie('node'))
    .map(([a, b]) => {
      const base = sql`${a.statement}`;
      base.append(' /* sep */ ').append(b.statement);
      return {
        statement: base,
        expectedValues: [...a.expectedValues, ...b.expectedValues],
        sentinels: [...a.sentinels, ...b.sentinels],
      };
    });

  return {
    node: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      leafValue,
      leafIdentifier,
      leafLiteral,
      leafSpreadUpdate,
      leafSpreadInsert,
      nested,
      joined,
      appended,
    ),
  };
}).node;

describe('SqlStatement property-based tests', () => {
  test('non-interference: non-RawSql values appear exclusively in .values and placeholders match 1-to-1', async () => {
    await fc.assert(
      fc.property(sqlTreeArb, ({ statement, expectedValues, sentinels }) => {
        // Every interpolated non-RawSql value appears in .values in order
        expect(statement.values).toEqual(expectedValues);

        // No interpolated non-RawSql value ever leaks into .text
        for (const sentinel of sentinels) {
          expect(statement.text).not.toContain(sentinel);
        }

        // Placeholders $1..$n in .text match .values.length 1-to-1 in order
        assertPlaceholdersMatchValues(statement);

        // Matches reference computation (covers both <=10 and >10 _buildText paths)
        const ref = computeReference(statement);

        expect(statement.text).toBe(ref.text);
        expect(statement.values).toEqual(ref.values);
      }),
      { numRuns: 200 },
    );
  });

  test('cached .text and .values after append() mutations always equal freshly computed results', async () => {
    const appendOpArb = fc.oneof(
      fc
        .tuple(
          fc.constantFrom(' AND x = ', ' OR y = ', ', '),
          fc.oneof(adversarialStringArb, fc.integer(), fc.constant(null)),
        )
        .map(([prefix, val]) => ({
          kind: 'stmt' as const,
          prefix,
          val,
        })),
      fc.constantFrom(' ORDER BY id', ' LIMIT 10', ' -- tail\n').map((raw) => ({
        kind: 'raw' as const,
        raw,
      })),
    );

    await fc.assert(
      fc.property(
        fc.array(appendOpArb, { minLength: 1, maxLength: 18 }),
        (ops) => {
          const mutated = sql`SELECT 1 WHERE true`;

          for (const op of ops) {
            // Prime caches before every mutation
            void mutated.text;
            void mutated.values;

            if (op.kind === 'stmt') {
              // oxlint-disable-next-line devmoods/sql-raw-literal -- test text
              mutated.append(sql`${sql.raw(op.prefix)}${op.val}`);
            } else {
              mutated.append(op.raw);
            }

            // Re-read after mutation and compare against fresh computation
            const ref = computeReference(mutated);

            expect(mutated.text).toBe(ref.text);
            expect(mutated.values).toEqual(ref.values);

            assertPlaceholdersMatchValues(mutated);
          }

          // Also compare against a brand-new statement built in one pass
          const fresh = sql`SELECT 1 WHERE true`;

          for (const op of ops) {
            if (op.kind === 'stmt') {
              // oxlint-disable-next-line devmoods/sql-raw-literal -- test text
              fresh.append(sql`${sql.raw(op.prefix)}${op.val}`);
            } else {
              fresh.append(op.raw);
            }
          }

          expect(mutated.text).toBe(fresh.text);
          expect(mutated.values).toEqual(fresh.values);
        },
      ),
      { numRuns: 150 },
    );
  });

  test('joinStatements() never mutates any input SqlStatement', async () => {
    await fc.assert(
      fc.property(
        fc.array(sqlTreeArb, { minLength: 0, maxLength: 6 }),
        fc.constantFrom(', ', ' AND ', ' OR ', '; '),
        adversarialStringArb,
        (items, sep, extraVal) => {
          const inputs = items.map((item) => item.statement);
          const snapshots = inputs.map((stmt) => ({
            text: stmt.text,
            values: [...stmt.values],
            pairs: stmt.stringsAndValues.map(([s, v]) => [s, v] as const),
          }));

          const joined = joinStatements(inputs, sep);
          // Mutate the joined statement after joining
          joined.append(sql` AND extra = ${extraVal}`);
          joined.append(' LIMIT 1');

          // Every input statement must be completely untouched
          for (let i = 0; i < inputs.length; i++) {
            expect(inputs[i].text).toBe(snapshots[i].text);
            expect(inputs[i].values).toEqual(snapshots[i].values);
            expect(inputs[i].stringsAndValues).toEqual(snapshots[i].pairs);
          }

          assertPlaceholdersMatchValues(joined);
        },
      ),
      { numRuns: 150 },
    );
  });

  test('sql.identifier() and sql.literal() never add parameter values', async () => {
    await fc.assert(
      fc.property(
        adversarialStringArb,
        fc.option(adversarialStringArb, { nil: null }),
        (ident, lit) => {
          const stmt = sql`SELECT ${sql.identifier(ident)}, ${sql.literal(lit)}`;

          expect(stmt.values).toEqual([]);

          assertPlaceholdersMatchValues(stmt);

          expect(stmt.text).toContain(`"${ident.replaceAll('"', '""')}"`);

          if (lit === null) {
            expect(stmt.text.endsWith(', NULL')).toBe(true);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
