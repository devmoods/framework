#!/usr/bin/env bash
# Checks the models of PostgresJobBackend and RedisJobBackend. See README.md.
#
# Usage: specs/jobs/check.sh [typecheck|test|simulate|verify|liveness]...
# Without arguments, it runs all of them. `verify` and `liveness` need Java 17
# or newer.
set -euo pipefail

cd "$(dirname "$0")"

QUINT_VERSION=0.35.0
quint() {
  npx --yes "@informalsystems/quint@${QUINT_VERSION}" "$@"
}

MODELS=(postgres_jobs redis_jobs)
SAMPLES="${SAMPLES:-100000}"

run_step() {
  case "$1" in
    typecheck)
      quint typecheck common.qnt
      for model in "${MODELS[@]}"; do
        quint typecheck "$model.qnt"
        quint typecheck "${model}_test.qnt"
      done
      ;;
    test)
      for model in "${MODELS[@]}"; do
        quint test "${model}_test.qnt" --main="${model}_test" --max-samples=1
      done
      ;;
    simulate)
      for model in "${MODELS[@]}"; do
        quint run "$model.qnt" \
          --init=simulationInit \
          --invariant=allInvariants \
          --max-samples="$SAMPLES" \
          --max-steps=40 \
          --backend=rust \
          --verbosity=1
      done
      ;;
    verify)
      # Every state that can be reached, within the TLC bounds in common.qnt
      for model in "${MODELS[@]}"; do
        for init in initFaults initJobs; do
          echo "-- $model, $init"
          quint verify "$model.qnt" --backend=tlc --init="$init" \
            --invariant=allInvariants
        done
      done
      ;;
    liveness)
      # Every job ends, on every fair path, without the idleMs timer
      for model in "${MODELS[@]}"; do
        echo "-- $model, initFaults"
        quint verify "$model.qnt" --backend=tlc --init=initFaults \
          --no-invariant --temporal=jobsEnd
      done
      ;;
    *)
      echo "Unknown step: $1. Use typecheck, test, simulate, verify or liveness." >&2
      exit 2
      ;;
  esac
}

if [ "$#" -eq 0 ]; then
  set -- typecheck test simulate verify liveness
fi
for step in "$@"; do
  echo "== $step"
  run_step "$step"
done
