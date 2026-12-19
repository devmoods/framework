#!/usr/bin/env bash
# Checks the model of postgres.transaction(). See README.md.
#
# Usage: specs/postgres-transactions/check.sh [typecheck|test|simulate|verify|traces]...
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
      # and the tests of the packages that use postgres.transaction(). In
      # express-extras only the test files that name Postgres or call
      # transaction(), as the others have no transactions. These still have
      # tests that can fail under load, like postgresJobs.spec.ts and
      # resources.spec.ts, which the jobs and lifecycle checks run too.
      local dir files package
      dir="$(mktemp -d)"
      # The tests of a package, with the steps in a folder of its own
      trace_tests() {
        local package="$1"
        shift
        POSTGRES_TRACE_DIR="$dir/$package" \
          pnpm --dir "../../packages/@devmoods/$package" run test --run "$@" || {
          rm -rf "$dir"
          exit 1
        }
      }
      for package in postgres fate sync-engine postgres-admin; do
        trace_tests "$package"
      done
      files="$(cd ../../packages/@devmoods/express-extras &&
        grep -rliE 'postgres|transaction\(' src --include='*.spec.ts' | sort)"
      # shellcheck disable=SC2086 -- one argument per file
      trace_tests express-extras $files
      for package in postgres fate sync-engine postgres-admin express-extras; do
        echo "@devmoods/$package:"
        node check-traces.ts "$dir/$package" || {
          echo "The traces are in $dir/$package." >&2
          exit 1
        }
      done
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
