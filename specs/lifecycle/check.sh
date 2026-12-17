#!/usr/bin/env bash
# Checks the models of the shared Pub/Sub sessions and of the resources of
# the app. See README.md.
#
# Usage: specs/lifecycle/check.sh [typecheck|test|simulate|verify]...
# Without arguments, it runs all of them. `verify` needs Java 17 or newer.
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
    *)
      echo "Unknown step: $1. Use typecheck, test, simulate or verify." >&2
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
