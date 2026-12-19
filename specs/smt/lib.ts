/**
 * Z3 and the helpers the proofs share. See README.md.
 *
 * A model is a function that builds Z3 terms. Its helpers (an HMAC, a URL
 * parser, `trim()`) are async functions on terms, given by the caller:
 *
 * - For a proof, they give uninterpreted functions, so the proof holds for
 *   any HMAC, URL parser and so on.
 * - For a conformance check, the inputs are values, and the helpers work out
 *   the value of their argument and call the real function. Then the result
 *   of the model is a value too, and must be what the real code gives.
 */
// oxlint-disable no-console -- A command line tool, it prints the result

import { init } from 'z3-solver';

const z3 = await init();
export const Z3 = z3.Context('main');

export type Bool = ReturnType<typeof Z3.Bool.const>;
export type Str = ReturnType<typeof Z3.String.const>;
export type Int = ReturnType<typeof Z3.Int.const>;
export type Real = ReturnType<typeof Z3.Real.const>;
export type Expr = Bool | Str | Int | Real;

/** Time for one query. All of them take some ms, so this is plenty. */
const TIMEOUT_MS = 5000;

let failures = 0;

const elapsed = (start: number) => `${Date.now() - start} ms`;

/**
 * Prove that `claim` holds for all values of its constants: its negation
 * must be `unsat`. On `sat`, print the counterexample.
 */
export async function prove(
  name: string,
  claim: Bool,
  { assuming = [] }: { assuming?: Bool[] } = {},
) {
  const start = Date.now();
  const solver = new Z3.Solver();
  solver.set('timeout', TIMEOUT_MS);
  for (const fact of assuming) {
    solver.add(fact);
  }
  solver.add(Z3.Not(claim));
  const result = await solver.check();
  if (result === 'unsat') {
    console.log(`  ok    ${name} (${elapsed(start)})`);
    return;
  }
  failures++;
  console.log(`  FAIL  ${name}: ${result} (${elapsed(start)})`);
  if (result === 'sat') {
    console.log(indent(solver.model().sexpr()));
  }
}

/**
 * The opposite of `prove()`: `claim` must NOT hold. For a property that is
 * false as it is often written, next to the proof of the right one. Prints
 * the values of `show` in the counterexample Z3 finds.
 */
export async function refute(
  name: string,
  claim: Bool,
  show: Record<string, Expr>,
) {
  const start = Date.now();
  const solver = new Z3.Solver();
  solver.set('timeout', TIMEOUT_MS);
  solver.add(Z3.Not(claim));
  const result = await solver.check();
  if (result !== 'sat') {
    failures++;
    console.log(`  FAIL  ${name}: expected a counterexample, got ${result}`);
    return;
  }
  const model = solver.model();
  const values = Object.entries(show).map(
    ([label, e]) => `${label} = ${model.eval(e, true).sexpr()}`,
  );
  console.log(`  false ${name} (${elapsed(start)}), as expected:`);
  console.log(indent(values.join('\n')));
}

/** Count a failed conformance case, and print what differs. */
export function mismatch(name: string, details: unknown) {
  failures++;
  console.log(`  FAIL  ${name}: the model and the code differ`);
  console.log(indent(JSON.stringify(details, null, 2)));
}

export function section(title: string) {
  console.log(`\n${title}`);
}

export function ok(name: string, start: number) {
  console.log(`  ok    ${name} (${elapsed(start)})`);
}

/** Print the result, and stop Z3: its threads would keep Node running. */
export function finish(): never {
  console.log(
    failures === 0 ? '\nAll checks passed.' : `\n${failures} failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

const indent = (text: string) => text.replace(/^/gm, '        ');

// Values of terms, for the conformance checks. The inputs are values, so the
// terms simplify to values.

export async function strValue(term: Str): Promise<string> {
  const value = await Z3.simplify(term);
  if (!Z3.isString(value) || !value.isString()) {
    throw new Error(`Not a string value: ${value.sexpr()}`);
  }
  // Z3 writes a backslash as \\, and other characters as \u{...}
  return value
    .asString()
    .replace(/\\(\\|u\{([0-9a-f]+)\})/g, (_, escaped: string, hex?: string) =>
      hex === undefined
        ? escaped
        : String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

export async function boolValue(term: Bool): Promise<boolean> {
  const value = await Z3.simplify(term);
  if (Z3.isTrue(value)) {
    return true;
  }
  if (Z3.isFalse(value)) {
    return false;
  }
  throw new Error(`Not a Boolean value: ${value.sexpr()}`);
}

export async function intValue(term: Int): Promise<number> {
  const value = await Z3.simplify(term);
  if (!Z3.isIntVal(value)) {
    throw new Error(`Not an integer value: ${value.sexpr()}`);
  }
  return Number(value.value());
}

/** A string helper for the conformance checks: the real function. */
export const concrete =
  (fn: (value: string) => string) =>
  async (term: Str): Promise<Str> =>
    Z3.String.val(fn(await strValue(term)));

/** A string helper for the proofs: an uninterpreted function. */
export const uninterpreted = (name: string) => {
  const decl = Z3.Function.declare(name, Z3.String.sort(), Z3.String.sort());
  return async (term: Str): Promise<Str> => decl.call(term) as Str;
};

/** The part of `s` before the first `separator`, or all of `s`. */
export const firstBefore = (s: Str, separator: string): Str => {
  const index = s.indexOf(separator);
  return Z3.If(index.eq(-1), s, s.extract(0, index)) as Str;
};

/**
 * A string value, as UTF-16 code units, like in JavaScript. (`String.val()`
 * takes UTF-8 bytes, and reads `\u{...}` in it.)
 */
export const S = (value: string): Str =>
  /^[\x20-\x5b\x5d-\x7e]*$/.test(value)
    ? Z3.String.val(value)
    : [...Array(value.length).keys()]
        .map((i) => Z3.String.fromCode(value.charCodeAt(i)))
        .reduce((a, b) => a.concat(b));
