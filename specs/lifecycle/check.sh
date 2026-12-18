#!/usr/bin/env bash
# Checks the models of the shared Pub/Sub sessions and of the resources of
# the app. See README.md.
#
# Usage: specs/lifecycle/check.sh [typecheck|test|simulate|verify|traces]...
# Without arguments, it runs all of them but `traces`. `verify` needs Java 17
# or newer. `traces` needs Postgres, Redis and the packages built, like the
# tests.
set -euo pipefail

cd "$(dirname "$0")"

QUINT_VERSION=0.35.0
quint() {
  npx --yes "@informalsystems/quint@${QUINT_VERSION}" "$@"
}

SAMPLES="${SAMPLES:-100000}"

run_step() {
  case "$1" in
    typecheck)
      quint typecheck pubsub.qnt
      quint typecheck pubsub_test.qnt
      quint typecheck pubsub_traces.qnt
      quint typecheck resources.qnt
      quint typecheck resources_test.qnt
      ;;
    test)
      quint test pubsub_test.qnt --main=pubsub_test --max-samples=1
      quint test resources_test.qnt --main=resources_test --max-samples=1
      ;;
    simulate)
      quint run pubsub.qnt \
        --init=simulationInit \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=40 \
        --backend=rust \
        --verbosity=1
      quint run resources.qnt \
        --init=simulationInit \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=60 \
        --backend=rust \
        --verbosity=1
      ;;
    verify)
      # Every state that can be reached, within the TLC bounds in the model
      for init in initPostgres initRedis; do
        echo "-- $init"
        quint verify pubsub.qnt --backend=tlc --init="$init" \
          --invariant=allInvariants
      done
      echo "-- resources"
      quint verify resources.qnt --backend=tlc --init=initTlc --step=tlcStep \
        --invariant=allInvariants
      ;;
    traces)
      # Runs of the real code: the express-extras tests write each step of
      # the Pub/Sub sessions of every backend, and each must be a run of the
      # model. Only the test files that make a backend, so the slow and
      # flaky others do not run twice in CI.
      local dir files
      dir="$(mktemp -d)"
      files="$(cd ../../packages/@devmoods/express-extras &&
        grep -rlE 'PostgresEventStreamBackend|RedisEventStreamBackend|PostgresJobBackend' \
          src --include='*.spec.ts' | sort)"
      # shellcheck disable=SC2086 -- one argument per file
      PUBSUB_TRACE_DIR="$dir" pnpm --dir ../../packages/@devmoods/express-extras run test --run $files
      node check-traces.ts "$dir" || {
        echo "The traces are in $dir." >&2
        exit 1
      }
      rm -rf "$dir"
      # A trace of a bug, so the check must fail on it
      node check-traces.ts fixtures --expect-failure
      ;;
    *)
      echo "Unknown step: $1. Use typecheck, test, simulate, verify or traces." >&2
      exit 2
      ;;
  esac
}

if [ "$#" -eq 0 ]; then
  set -- typecheck test simulate verify
fi
for step in "$@"; do
  echo "== $step"
  run_step "$step"
done
