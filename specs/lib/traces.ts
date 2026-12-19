/**
 * Checks traces of the code against a Quint model: each trace becomes a
 * `run` of the steps of the model, and `quint test` runs them. Used by
 * check-traces.ts in specs/postgres-transactions and specs/lifecycle,
 * check-resources-traces.ts in specs/lifecycle, and check-postgres-traces.ts
 * and check-redis-traces.ts in specs/jobs.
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
import { join, relative } from 'node:path';

const QUINT_VERSION = '0.35.0';
/** How many failing traces to show the model state for. */
const MAX_REPORTS = 5;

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
  /** The Quint module with the steps, in `specDir`. */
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
  /** The state of the code before the event, as a Quint value. */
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
export function checkTraces<E extends TraceEvent>(
  model: TraceModel<E>,
  traceDir: string,
  expectFailure: boolean,
): never {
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

  /**
   * The run of a trace. Before each step (after it, with `stateAfter`),
   * `stepCheck` checks that the model has the state of the code. One line
   * per step, so the line that Quint
   * points to is the step that failed. With `upTo`, it stops before that
   * event, and prints the state of the model.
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
      const check = {
        text: `      .then(stepCheck(${model.state(event, trace)}))`,
        event: i,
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

  /** Writes `<name>.qnt` in `outDir`, and returns its lines. */
  const writeModule = (name: string, runs: Line[][]): Line[] => {
    const lines: Line[] = [
      { text: '// Written by check-traces.ts. Do not edit.' },
      { text: `module ${name} {` },
      { text: `  import ${model.module}.* from "../../${model.module}"` },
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
  };

  /** `quint test` of `<name>.qnt` in `outDir`. */
  const quintTest = (name: string) => {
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
  };

  const moduleName = 'generated_test';
  const fileName = `${moduleName}.qnt`;
  const lines = writeModule(
    moduleName,
    checked.map((trace, index) => runLines(index, trace)),
  );
  const { ok, output } = quintTest(moduleName);

  console.log(
    `Checked ${checked.length} ${model.noun} against the model, from ${all.length} in the traces.`,
  );
  for (const [reason, count] of skipped) {
    console.log(`Skipped ${count}: ${reason}`);
  }

  const failed = failedRuns(output, fileName);
  if (!ok && failed.size === 0) {
    // Not a run that failed, like a parse error
    console.error(output);
    console.error(`The runs are in ${outDir}.`);
    process.exit(1);
  }

  if (expectFailure) {
    if (failed.size < checked.length) {
      console.error(
        `${checked.length - failed.size} of the ${model.noun} follow the model, but none should.`,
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

  console.error(`\n${failed.size} ${model.noun} do not follow the model.`);
  let reported = 0;
  for (const [run, { line: lineNumber, error }] of failed) {
    if (reported++ === MAX_REPORTS) {
      console.error(`\nAnd ${failed.size - MAX_REPORTS} more.`);
      break;
    }
    const index = Number(/\d+/.exec(run)![0]);
    const trace = checked[index];
    const eventIndex =
      lineNumber === undefined ? undefined : lines[lineNumber - 1]?.event;
    console.error(`\n${trace.name}`);
    if (lineNumber === undefined || eventIndex === undefined) {
      // Like an error in the model itself
      console.error(`  Quint failed in run ${run} of ${fileName}:`);
      console.error(error.replaceAll(/^/gm, '    '));
      continue;
    }
    const event = trace.events[eventIndex];
    const isCheck = lines[lineNumber - 1].text.includes('stepCheck(');
    const when = model.stateAfter?.(event) ? 'after' : 'before';
    const {
      state,
      testFile: _f,
      test: _t,
      [model.key]: _k,
      ...step
    } = event as E & Record<string, unknown>;
    console.error(
      isCheck
        ? `  ${when === 'after' ? 'After' : 'Before'} step ${eventIndex}, the code and the model are in different states.`
        : `  The model can not take step ${eventIndex}.`,
    );
    console.error(`  Step: ${JSON.stringify(step)}`);
    console.error(`  The code ${when} it: ${JSON.stringify(state)}`);
    console.error(`  The steps before it:`);
    const init = model.init(trace);
    console.error(`    ${init.text}`);
    for (const before of trace.events.slice(init.events, eventIndex)) {
      console.error(`    ${model.step(before, trace)}`);
    }
    // Run the trace up to the step, and print the state of the model
    writeModule('explain_test', [runLines(index, trace, eventIndex)]);
    const explained = quintTest('explain_test');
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
