#!/usr/bin/env bash
# Checks the models of the shared Pub/Sub sessions, the resources of the
# app, the stream backpressure and the shared live bus of fate. See
# README.md.
#
# Usage: specs/lifecycle/check.sh [typecheck|test|simulate|verify|traces]...
# Without arguments, it runs all of them but `traces`. `verify` needs Java 17
# or newer. `traces` needs Postgres, Redis and the packages built, like the
# tests.
#
# `traces` runs the tests first, or checks the traces in TRACES_DIR when it is
# set, like specs/check-traces.sh does.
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
      quint typecheck resources_traces.qnt
      quint typecheck streams.qnt
      quint typecheck streams_test.qnt
      quint typecheck livebus.qnt
      quint typecheck livebus_test.qnt
      ;;
    test)
      quint test pubsub_test.qnt --main=pubsub_test --max-samples=1
      quint test resources_test.qnt --main=resources_test --max-samples=1
      quint test streams_test.qnt --main=streams_test --max-samples=1
      quint test livebus_test.qnt --main=livebus_test --max-samples=1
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
      quint run streams.qnt \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=30 \
        --backend=rust \
        --verbosity=1
      quint run livebus.qnt \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=40 \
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
      echo "-- streams"
      quint verify streams.qnt --backend=tlc --invariant=allInvariants
      echo "-- livebus"
      quint verify livebus.qnt --backend=tlc --init=initTlc --step=tlcStep \
        --invariant=allInvariants
      ;;
    traces)
      # Runs of the real code: the express-extras tests write each step of
      # the Pub/Sub sessions of every backend, and of start() and the
      # shutdown of every app, and each must be a run of its model.
      local dir="${TRACES_DIR:-}"
      if [ -z "$dir" ]; then
        dir="$(mktemp -d)"
        ../lib/record-traces.sh "$dir" lifecycle || {
          rm -rf "$dir"
          exit 1
        }
      fi
      node check-traces.ts "$dir/pubsub" || {
        echo "The traces are in $dir/pubsub." >&2
        exit 1
      }
      node check-resources-traces.ts "$dir/resources" || {
        echo "The traces are in $dir/resources." >&2
        exit 1
      }
      # check-traces.sh removes its own
      if [ -z "${TRACES_DIR:-}" ]; then
        rm -rf "$dir"
      fi
      # Traces of bugs, so the checks must fail on them
      node check-traces.ts fixtures --expect-failure
      node check-resources-traces.ts fixtures/resources --expect-failure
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
