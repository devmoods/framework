/**
 * Checks traces of the code against a Quint model: each trace becomes a
 * `run` of the steps of the model, and `quint test` runs them. Used by
 * check-traces.ts in specs/postgres-transactions and specs/lifecycle,
 * check-resources-traces.ts in specs/lifecycle, and check-postgres-traces.ts
 * and check-redis-traces.ts in specs/jobs.
 */
// oxlint-disable no-console -- A command line tool, it prints the result

import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative } from 'node:path';

const QUINT_VERSION = '0.35.0';
/** How many failing traces to show the model state for. */
const MAX_REPORTS = 5;
/** The fewest runs for one `quint test`, as each takes a second to start. */
const MIN_RUNS_PER_PROCESS = 5;

/** What every event has. The collector in the tests adds the test. */
export interface TraceEvent {
  testFile: string | null;
  test: string | null;
  step: string;
  state?: unknown;
}

export interface Trace<E extends TraceEvent> {
  name: string;
  events: E[];
}

export interface TraceModel<E extends TraceEvent> {
  /** The folder of the model. */
  specDir: string;
  /**
   * The Quint module with the steps, in `specDir`. It has the type
   * `CodeState`, and `stepCheck` that takes one.
   */
  module: string;
  /** What a trace is, like "transactions". */
  noun: string;
  /** The variable that makes the tests write the traces. */
  traceDirVariable: string;
  /** The field of an event that says which trace it is in, per file. */
  key: keyof E & string;
  /**
   * The events to check, when the model ends before the trace does. All by
   * default.
   */
  trim?(events: E[]): E[];
  /** Why the trace can not be checked, or null when it can. */
  skipReason(trace: Trace<E>): string | null;
  /** The first line of the run, and how many events it takes. */
  init(trace: Trace<E>): { text: string; events: number };
  /**
   * The state of the code before the event, as a Quint value of the type
   * `CodeState`. It can not read the state of the model.
   */
  state(event: E, trace: Trace<E>): string;
  /**
   * True when the event has the state of the code after its step, not
   * before: the check then comes after the step.
   */
  stateAfter?(event: E): boolean;
  /** The step of the event, as a Quint action. */
  step(event: E, trace: Trace<E>): string;
}

/** A comment on one line, whatever the test name has in it. */
function comment(text: string): string {
  return `// ${text.replaceAll(/\s+/g, ' ')}`;
}

interface Line {
  text: string;
  /** The index of the event the line checks, if any. */
  event?: number;
  /** The state of the code that the line has the name of, if any. */
  state?: string;
}

export function readTraces<E extends TraceEvent>(
  dir: string,
  key: keyof E & string,
): Trace<E>[] {
  const traces = new Map<string, Trace<E>>();
  const files = readdirSync(dir).filter((file) => file.endsWith('.ndjson'));

  for (const file of files.sort()) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n');

    for (const line of lines) {
      if (line.trim() === '') {
        continue;
      }
      const event = JSON.parse(line) as E;
      // The ids are counted per test file
      const id = `${file}:${String(event[key])}`;
      let trace = traces.get(id);
      if (!trace) {
        trace = {
          name: `${event.testFile ?? '?'} > ${event.test ?? '(no test)'}`,
          events: [],
        };
        traces.set(id, trace);
      }
      trace.events.push(event);
    }
  }
  return [...traces.values()];
}

/**
 * Checks the traces in `traceDir`, prints the result, and exits. With
 * `expectFailure`, it fails when a trace passes: for a trace of a bug, to
 * check that the check finds it.
 */
export async function checkTraces<E extends TraceEvent>(
  model: TraceModel<E>,
  traceDir: string,
  expectFailure: boolean,
): Promise<never> {
  const { specDir } = model;
  const all = readTraces<E>(traceDir, model.key).map((trace) => ({
    ...trace,
    events: model.trim ? model.trim(trace.events) : trace.events,
  }));
  const skipped = new Map<string, number>();
  const checked: Trace<E>[] = [];

  for (const trace of all) {
    const reason = model.skipReason(trace);
    if (reason) {
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    } else {
      checked.push(trace);
    }
  }

  if (checked.length === 0) {
    console.error(
      `No ${model.noun} to check in ${traceDir}. Run the tests with ${model.traceDirVariable}=${traceDir} first.`,
    );
    process.exit(1);
  }

  // A folder of its own, so two checks can run at the same time
  mkdirSync(join(specDir, '.traces'), { recursive: true });
  const outDir = mkdtempSync(join(specDir, '.traces', 'run-'));

  /** The name of each state of the code: the same state has one name. */
  const stateNames = new Map<string, string>();
  const stateName = (state: string): string => {
    let name = stateNames.get(state);
    if (!name) {
      name = `codeState${stateNames.size}`;
      stateNames.set(state, name);
    }
    return name;
  };

  /**
   * The run of a trace. Before each step (after it, with `stateAfter`),
   * `stepCheck` checks that the model has the state of the code. One line
   * per step, so the line that Quint points to is the step that failed.
   * With `upTo`, it stops before that event, and prints the state of the
   * model.
   */
  const runLines = (index: number, trace: Trace<E>, upTo?: number): Line[] => {
    const init = model.init(trace);
    const lines: Line[] = [
      { text: `  ${comment(trace.name)}` },
      { text: `  run trace${index}Test =` },
      {
        text: `    ${init.text}`,
        event: init.events > 0 ? init.events - 1 : undefined,
      },
    ];
    const end = upTo ?? trace.events.length;

    for (let i = init.events; i < end; i++) {
      const event = trace.events[i];
      const state = model.state(event, trace);
      const check = {
        text: `      .then(stepCheck(${stateName(state)}))`,
        event: i,
        state,
      };
      const step = {
        text: `      .then(${model.step(event, trace)})`,
        event: i,
      };
      lines.push(
        ...(model.stateAfter?.(event) ? [step, check] : [check, step]),
      );
    }
    if (upTo !== undefined) {
      lines.push({ text: '      .expect(printModel)' });
    }
    return lines;
  };

  /**
   * Writes `<name>.qnt` in `outDir`, and returns its lines. Each state of
   * the code is written once, and the runs use its name: Quint takes most of
   * its time to infer the types and effects of the runs, and a record in
   * each check made that more than twice as slow.
   */
  const writeModule = (name: string, runs: Line[][]): Line[] => {
    const lines: Line[] = [
      { text: '// Written by check-traces.ts. Do not edit.' },
      { text: `module ${name} {` },
      { text: `  import ${model.module}.* from "../../${model.module}"` },
    ];

    const states = new Set(
      runs.flat().flatMap(({ state }) => (state === undefined ? [] : [state])),
    );

    for (const state of states) {
      lines.push({
        text: `  pure val ${stateName(state)}: CodeState = ${state}`,
      });
    }
    for (const run of runs) {
      lines.push({ text: '' }, ...run);
    }
    lines.push({ text: '}' });
    writeFileSync(
      join(outDir, `${name}.qnt`),
      `${lines.map((line) => line.text).join('\n')}\n`,
    );
    return lines;
  };

  /** Runs Quint, and gives its output. */
  const quint = (args: string[]) =>
    new Promise<{ ok: boolean; output: string }>((resolve, reject) => {
      const child = spawn(
        'npx',
        ['--yes', `@informalsystems/quint@${QUINT_VERSION}`, ...args],
        { cwd: specDir },
      );
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (data) => (output += data));
      child.stderr.setEncoding('utf8').on('data', (data) => (output += data));
      child.on('error', reject);
      child.on('close', (code) => resolve({ ok: code === 0, output }));
    });

  /** `quint test` of `<name>.qnt` in `outDir`. */
  const quintTest = (name: string) =>
    quint([
      'test',
      relative(specDir, join(outDir, `${name}.qnt`)),
      '--max-samples=1',
      // The Rust one fails on long runs: "recursion limit exceeded"
      '--backend=typescript',
    ]);

  // Tests often do the same steps many times, like a property test. Each
  // run is checked once: the first trace with those steps, and how many have
  // them.
  const runs = new Map<string, { trace: Trace<E>; count: number }>();

  for (const trace of checked) {
    // Without the comment and the name of the run
    const key = runLines(0, trace)
      .slice(2)
      .map((line) => line.text)
      .join('\n');
    const run = runs.get(key);
    if (run) {
      run.count++;
    } else {
      runs.set(key, { trace, count: 1 });
    }
  }
  const unique = [...runs.values()];

  // Quint checks the runs one by one, so they are split over some
  // processes that run at the same time. Every so many, so the long runs of
  // one test are not all in one of them.
  const processes = Math.max(
    1,
    Math.min(
      availableParallelism(),
      Math.floor(unique.length / MIN_RUNS_PER_PROCESS),
    ),
  );
  const modules = Array.from({ length: processes }, (_, number) => {
    const indexes = unique
      .map((_run, index) => index)
      .filter((index) => index % processes === number);
    const name = `generated_${number}_test`;
    const lines = writeModule(
      name,
      indexes.map((index) => runLines(index, unique[index].trace)),
    );
    return { name, fileName: `${name}.qnt`, lines };
  });
  if (processes > 1) {
    // npx installs Quint the first time. Once, not in each process at the
    // same time.
    const { ok, output } = await quint(['--version']);
    if (!ok) {
      console.error(output);
      process.exit(1);
    }
  }
  const results = await Promise.all(
    modules.map((module) => quintTest(module.name)),
  );

  const different =
    unique.length < checked.length ? ` (${unique.length} different)` : '';
  console.log(
    `Checked ${checked.length} ${model.noun}${different} against the model, from ${all.length} in the traces.`,
  );
  for (const [reason, count] of skipped) {
    console.log(`Skipped ${count}: ${reason}`);
  }

  /** Each failed run, with the module it is in. */
  const failed = new Map<
    string,
    { line?: number; error: string; module: (typeof modules)[number] }
  >();
  results.forEach(({ ok, output }, index) => {
    const module = modules[index];
    const failedHere = failedRuns(output, module.fileName);
    if (!ok && failedHere.size === 0) {
      // Not a run that failed, like a parse error
      console.error(output);
      console.error(`The runs are in ${outDir}.`);
      process.exit(1);
    }
    for (const [run, result] of failedHere) {
      failed.set(run, { ...result, module });
    }
  });
  const ok = failed.size === 0;
  /** How many traces the runs that failed, or passed, stand for. */
  const tracesIn = (didFail: boolean) =>
    unique
      .filter((_, index) => failed.has(`trace${index}Test`) === didFail)
      .reduce((sum, run) => sum + run.count, 0);

  if (expectFailure) {
    if (failed.size < unique.length) {
      console.error(
        `${tracesIn(false)} of the ${model.noun} follow the model, but none should.`,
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

  console.error(`\n${tracesIn(true)} ${model.noun} do not follow the model.`);
  let reported = 0;
  // In the order of the runs, not of the modules
  const failedInOrder = [...failed].sort(
    ([a], [b]) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]),
  );

  for (const [run, { line: lineNumber, error, module }] of failedInOrder) {
    if (reported++ === MAX_REPORTS) {
      console.error(`\nAnd ${failed.size - MAX_REPORTS} more runs.`);
      break;
    }
    const index = Number(/\d+/.exec(run)![0]);
    const { trace, count } = unique[index];
    const { lines, fileName } = module;
    const eventIndex =
      lineNumber === undefined ? undefined : lines[lineNumber - 1]?.event;
    console.error(`\n${trace.name}`);
    if (count > 1) {
      console.error(`  And ${count - 1} more with the same steps.`);
    }
    if (lineNumber === undefined || eventIndex === undefined) {
      // Like an error in the model itself
      console.error(`  Quint failed in run ${run} of ${fileName}:`);
      console.error(error.replaceAll(/^/gm, '    '));
      continue;
    }
    const event = trace.events[eventIndex];
    const isCheck = lines[lineNumber - 1].text.includes('stepCheck(');
    const when = model.stateAfter?.(event) ? 'After' : 'Before';
    const {
      state,
      testFile: _f,
      test: _t,
      [model.key]: _k,
      ...step
    } = event as E & Record<string, unknown>;
    console.error(
      isCheck
        ? `  ${when} step ${eventIndex}, the code and the model are in different states.`
        : `  The model can not take step ${eventIndex}.`,
    );
    console.error(`  Step: ${JSON.stringify(step)}`);
    console.error(
      `  The code ${when.toLowerCase()} it: ${JSON.stringify(state)}`,
    );
    console.error(`  The steps before it:`);
    const init = model.init(trace);
    console.error(`    ${init.text}`);
    for (const before of trace.events.slice(init.events, eventIndex)) {
      console.error(`    ${model.step(before, trace)}`);
    }
    // Run the trace up to the step, and print the state of the model
    writeModule('explain_test', [runLines(index, trace, eventIndex)]);
    const explained = await quintTest('explain_test');
    const modelState = /^> model (\{[\s\S]*?\n\})$/m.exec(explained.output);
    console.error(
      `  The model before it: ${modelState ? modelState[1] : explained.output}`,
    );
  }
  console.error(`\nThe runs are in ${outDir}.`);
  process.exit(1);
}

/**
 * Each failed run, and the line of the file that Quint points to in it, or
 * the error when it points somewhere else, like a line of the model.
 */
function failedRuns(
  output: string,
  file: string,
): Map<string, { line?: number; error: string }> {
  const failed = new Map<string, { line?: number; error: string }>();
  const header = /^\s+\d+\) (trace\d+Test):$/gm;
  const headers = [...output.matchAll(header)];
  const at = new RegExp(
    String.raw`^\s+at .*${file.replaceAll('.', String.raw`\.`)}:(\d+):`,
    'm',
  );
  headers.forEach((match, i) => {
    const end = headers[i + 1]?.index ?? output.length;
    const section = output.slice(match.index + match[0].length, end);
    const line = at.exec(section);
    failed.set(match[1], {
      line: line ? Number(line[1]) : undefined,
      error: section.trim(),
    });
  });
  return failed;
}

/** Reads `<trace dir> [--expect-failure]` from the command line. */
export function parseArgs(): { traceDir: string; expectFailure: boolean } {
  const args = process.argv.slice(2);
  const traceDir = args.find((arg) => !arg.startsWith('--'));
  if (!traceDir) {
    console.error('Usage: node check-traces.ts <trace dir> [--expect-failure]');
    process.exit(2);
  }
  return { traceDir, expectFailure: args.includes('--expect-failure') };
}

export function int(value: unknown, what = 'a number'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Not ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function oneOf(value: unknown, allowed: Set<string>): string {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new Error(`Unknown value in the trace: ${JSON.stringify(value)}`);
  }
  return value;
}

export function bool(value: unknown): string {
  if (typeof value !== 'boolean') {
    throw new Error(`Not a boolean: ${JSON.stringify(value)}`);
  }
  return String(value);
}
