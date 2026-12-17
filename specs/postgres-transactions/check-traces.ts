/**
 * Checks the traces of `postgres.transaction()` against the model: each
 * transaction becomes a run of the steps in traces.qnt, and `quint test`
 * runs them. See README.md.
 *
 * Usage: node check-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the postgres tests write with
 * POSTGRES_TRACE_DIR set. With --expect-failure, it fails when the traces
 * pass: for a trace of a bug, to check that the check finds it.
 */
// oxlint-disable no-console -- A command line tool, it prints the result

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const QUINT_VERSION = '0.35.0';
/** How many failing transactions to show the model state for. */
const MAX_REPORTS = 5;

interface State {
  queue: number;
  savepoints: string[];
  commitHooks: number[];
  scopes: number;
  isBroken: boolean;
  abortError: boolean;
  isFinishing: boolean;
  isReleased: boolean;
  isCommitted: boolean;
  isRolledBack: boolean;
}

interface TraceEvent {
  testFile: string | null;
  test: string | null;
  tx: number;
  step: string;
  kind?: string;
  result?: string;
  frame?: number;
  child?: number;
  reason?: string;
  state: State;
}

interface Trace {
  name: string;
  events: TraceEvent[];
}

const KINDS = new Set([
  'BEGIN',
  'USER',
  'SAVEPOINT',
  'RELEASE',
  'ROLLBACK_TO',
  'COMMIT',
  'ROLLBACK',
]);
const RESULTS = new Set([
  'ok',
  'rollback',
  'aborted',
  'error',
  'transport',
  'notSent',
]);

const specDir = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const expectFailure = args.includes('--expect-failure');
const traceDir = args.find((arg) => !arg.startsWith('--'));
if (!traceDir) {
  console.error('Usage: node check-traces.ts <trace dir> [--expect-failure]');
  process.exit(2);
}

function readTraces(dir: string): Trace[] {
  const traces = new Map<string, Trace>();
  const files = readdirSync(dir).filter((file) => file.endsWith('.ndjson'));
  for (const file of files.sort()) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n');
    for (const line of lines) {
      if (line.trim() === '') {
        continue;
      }
      const event = JSON.parse(line) as TraceEvent;
      // The ids of transactions are counted per test file
      const key = `${file}:${event.tx}`;
      let trace = traces.get(key);
      if (!trace) {
        trace = {
          name: `${event.testFile ?? '?'} > ${event.test ?? '(no test)'}`,
          events: [],
        };
        traces.set(key, trace);
      }
      trace.events.push(event);
    }
  }
  return [...traces.values()];
}

/** Why the trace can not be checked, or null when it can. */
function skipReason(trace: Trace): string | null {
  const outOfModel = trace.events.find((event) => event.step === 'outOfModel');
  if (outOfModel) {
    return `out of the model: ${String(outOfModel.reason)}`;
  }
  if (trace.events[0]?.step !== 'begin') {
    return 'started before the trace';
  }
  return null;
}

function int(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Not a frame: ${JSON.stringify(value)}`);
  }
  return value;
}

function oneOf(value: unknown, allowed: Set<string>): string {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new Error(`Unknown value in the trace: ${JSON.stringify(value)}`);
  }
  return value;
}

function bool(value: unknown): string {
  if (typeof value !== 'boolean') {
    throw new Error(`Not a boolean: ${JSON.stringify(value)}`);
  }
  return String(value);
}

function savepointNumber(name: unknown): number {
  const match = typeof name === 'string' ? /^sp_(\d+)$/.exec(name) : null;
  if (!match) {
    throw new Error(`Not a savepoint of postgres.transaction(): ${name}`);
  }
  return Number(match[1]);
}

function quintState(state: State): string {
  return `{ ${[
    `queue: ${int(state.queue)}`,
    `savepoints: [${state.savepoints.map(savepointNumber).join(', ')}]`,
    `commitHooks: [${state.commitHooks.map(int).join(', ')}]`,
    `scopes: ${int(state.scopes)}`,
    `isBroken: ${bool(state.isBroken)}`,
    `abortError: ${bool(state.abortError)}`,
    `isFinishing: ${bool(state.isFinishing)}`,
    `isReleased: ${bool(state.isReleased)}`,
    `isCommitted: ${bool(state.isCommitted)}`,
    `isRolledBack: ${bool(state.isRolledBack)}`,
  ].join(', ')} }`;
}

function quintStep(event: TraceEvent): string {
  switch (event.step) {
    case 'begin':
      return 'stepBegin';
    case 'queryDone':
      return `stepQueryDone("${oneOf(event.kind, KINDS)}", "${oneOf(event.result, RESULTS)}")`;
    case 'userQuery':
      return `stepUserQuery(${int(event.frame)})`;
    case 'onCommit':
      return `stepOnCommit(${int(event.frame)})`;
    case 'nested':
      return `stepNested(${int(event.frame)}, ${int(event.child)})`;
    case 'callbackReturns':
      return `stepCallbackReturns(${int(event.frame)})`;
    case 'callbackThrows':
      return `stepCallbackThrows(${int(event.frame)})`;
    case 'continues':
      return `stepContinues(${int(event.frame)})`;
    case 'clientError':
      return 'stepClientError';
    case 'end':
      return 'stepEnd';
    default:
      throw new Error(`Unknown step: ${JSON.stringify(event.step)}`);
  }
}

/** A comment on one line, whatever the test name has in it. */
function comment(text: string): string {
  return `// ${text.replaceAll(/\s+/g, ' ')}`;
}

interface Line {
  text: string;
  /** The index of the event the line checks, if any. */
  event?: number;
}

/**
 * The run of a trace. Before each step, `stepCheck` checks that the model
 * has the state of the code. One line per step, so the line that Quint
 * points to is the step that failed. With `upTo`, it stops before that
 * event, and prints the state of the model.
 */
function runLines(index: number, trace: Trace, upTo?: number): Line[] {
  const lines: Line[] = [
    { text: `  ${comment(trace.name)}` },
    { text: `  run trace${index}Test =` },
    { text: '    stepBegin', event: 0 },
  ];
  const end = upTo ?? trace.events.length;
  for (let i = 1; i < end; i++) {
    const event = trace.events[i];
    lines.push({
      text: `      .then(stepCheck(${quintState(event.state)}))`,
      event: i,
    });
    lines.push({ text: `      .then(${quintStep(event)})`, event: i });
  }
  if (upTo !== undefined) {
    lines.push({ text: '      .expect(printModel)' });
  }
  return lines;
}

/** Writes `<name>.qnt` in `outDir`, and returns its lines. */
function writeModule(name: string, runs: Line[][]): Line[] {
  const lines: Line[] = [
    { text: '// Written by check-traces.ts. Do not edit.' },
    { text: `module ${name} {` },
    { text: '  import traces.* from "../../traces"' },
  ];
  for (const run of runs) {
    lines.push({ text: '' }, ...run);
  }
  lines.push({ text: '}' });
  writeFileSync(
    join(outDir, `${name}.qnt`),
    `${lines.map((line) => line.text).join('\n')}\n`,
  );
  return lines;
}

/** `quint test` of `<name>.qnt` in `outDir`. */
function quintTest(name: string) {
  const result = spawnSync(
    'npx',
    [
      '--yes',
      `@informalsystems/quint@${QUINT_VERSION}`,
      'test',
      relative(specDir, join(outDir, `${name}.qnt`)),
      '--max-samples=1',
      // The Rust one fails on long runs: "recursion limit exceeded"
      '--backend=typescript',
    ],
    { cwd: specDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  if (result.error) {
    throw result.error;
  }
  return { ok: result.status === 0, output: result.stdout + result.stderr };
}

/** The first line of the file that Quint points to in each failed run. */
function failedLines(output: string, file: string): Map<string, number> {
  const failed = new Map<string, number>();
  const pattern = new RegExp(
    String.raw`^\s+\d+\) (trace\d+Test):\n(?:.*\n)*?\s+at .*${file.replaceAll('.', String.raw`\.`)}:(\d+):`,
    'gm',
  );
  for (const match of output.matchAll(pattern)) {
    failed.set(match[1], Number(match[2]));
  }
  return failed;
}

const all = readTraces(traceDir);
const skipped = new Map<string, number>();
const checked: Trace[] = [];
for (const trace of all) {
  const reason = skipReason(trace);
  if (reason) {
    skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  } else {
    checked.push(trace);
  }
}

if (checked.length === 0) {
  console.error(
    `No transactions to check in ${traceDir}. Run the tests with POSTGRES_TRACE_DIR=${traceDir} first.`,
  );
  process.exit(1);
}

// A folder of its own, so two checks can run at the same time
mkdirSync(join(specDir, '.traces'), { recursive: true });
const outDir = mkdtempSync(join(specDir, '.traces', 'run-'));
const runs = checked.map((trace, index) => runLines(index, trace));
const moduleName = 'generated_test';
const fileName = `${moduleName}.qnt`;
const lines = writeModule(moduleName, runs);
const { ok, output } = quintTest(moduleName);

console.log(
  `Checked ${checked.length} transactions against the model, from ${all.length} in the traces.`,
);
for (const [reason, count] of skipped) {
  console.log(`Skipped ${count}: ${reason}`);
}

const failed = failedLines(output, fileName);
if (!ok && failed.size === 0) {
  // Not a run that failed, like a parse error
  console.error(output);
  console.error(`The runs are in ${outDir}.`);
  process.exit(1);
}

if (expectFailure) {
  if (failed.size < checked.length) {
    console.error(
      `${checked.length - failed.size} of the transactions follow the model, but none should.`,
    );
    process.exit(1);
  }
  console.log('None of them follow the model, as it should be.');
  rmSync(outDir, { recursive: true });
  process.exit(0);
}

if (ok) {
  console.log('All of them follow the model.');
  rmSync(outDir, { recursive: true });
  process.exit(0);
}

console.error(`\n${failed.size} transactions do not follow the model.`);
let reported = 0;
for (const [run, lineNumber] of failed) {
  if (reported++ === MAX_REPORTS) {
    console.error(`\nAnd ${failed.size - MAX_REPORTS} more.`);
    break;
  }
  const index = Number(/\d+/.exec(run)![0]);
  const trace = checked[index];
  const eventIndex = lines[lineNumber - 1]?.event;
  console.error(`\n${trace.name}`);
  if (eventIndex === undefined) {
    console.error(`  Quint failed on line ${lineNumber} of ${fileName}.`);
    continue;
  }
  const event = trace.events[eventIndex];
  const isCheck = lines[lineNumber - 1].text.includes('stepCheck(');
  const { state, testFile: _f, test: _t, tx: _x, ...step } = event;
  console.error(
    isCheck
      ? `  Before step ${eventIndex}, the code and the model are in different states.`
      : `  The model can not take step ${eventIndex}.`,
  );
  console.error(`  Step: ${JSON.stringify(step)}`);
  console.error(`  The code before it: ${JSON.stringify(state)}`);
  console.error(`  The steps before it:`);
  for (const before of trace.events.slice(0, eventIndex)) {
    console.error(`    ${quintStep(before)}`);
  }
  // Run the trace up to the step, and print the state of the model
  writeModule('explain_test', [runLines(index, trace, eventIndex)]);
  const explained = quintTest('explain_test');
  const model = /^> model (\{[\s\S]*?\n\})$/m.exec(explained.output);
  console.error(
    `  The model before it: ${model ? model[1] : explained.output}`,
  );
}
console.error(`\nThe runs are in ${outDir}.`);
process.exit(1);
