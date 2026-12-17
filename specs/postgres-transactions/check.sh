#!/usr/bin/env bash
# Checks the model of postgres.transaction(). See README.md.
#
# Usage: specs/postgres-transactions/check.sh [typecheck|test|simulate|verify|traces]...
# Without arguments, it runs all of them but `traces`. `verify` needs Java 17
# or newer. `traces` needs Postgres and the packages built, like the tests.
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
      # Runs of the real code: the postgres tests write each step of every
      # transaction, and each must be a run of the model
      local dir
      dir="$(mktemp -d)"
      POSTGRES_TRACE_DIR="$dir" pnpm --dir ../../packages/@devmoods/postgres run test --run
      node check-traces.ts "$dir" || {
        echo "The traces are in $dir." >&2
        exit 1
      }
      rm -rf "$dir"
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
