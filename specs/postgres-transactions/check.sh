#!/usr/bin/env bash
# Checks the model of postgres.transaction(). See README.md.
#
# Usage: specs/postgres-transactions/check.sh [typecheck|test|simulate|verify|traces]...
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
      quint typecheck transactions.qnt
      quint typecheck transactions_test.qnt
      quint typecheck traces.qnt
      ;;
    test)
      quint test transactions_test.qnt --max-samples=1
      ;;
    simulate)
      quint run transactions.qnt --main=bounded \
        --init=simulationInit \
        --step=simulationStep \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=40 \
        --verbosity=1
      ;;
    verify)
      # Every state that can be reached, within the bounds in the model
      quint verify transactions.qnt --main=bounded --backend=tlc --invariant=allInvariants
      ;;
    traces)
      # Runs of the real code: the tests write each step of every
      # transaction, and each must be a run of the model. The postgres tests,
      # and the tests of the packages that use postgres.transaction().
      local dir="${TRACES_DIR:-}" package
      if [ -z "$dir" ]; then
        dir="$(mktemp -d)"
        ../lib/record-traces.sh "$dir" transactions || {
          rm -rf "$dir"
          exit 1
        }
      fi
      for package in postgres fate sync-engine postgres-admin express-extras; do
        echo "@devmoods/$package:"
        node check-traces.ts "$dir/transactions/$package" || {
          echo "The traces are in $dir/transactions/$package." >&2
          exit 1
        }
      done
      # check-traces.sh removes its own
      if [ -z "${TRACES_DIR:-}" ]; then
        rm -rf "$dir"
      fi
      # A trace of a bug that is fixed, so the check must fail on it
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
