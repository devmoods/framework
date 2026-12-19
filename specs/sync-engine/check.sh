#!/usr/bin/env bash
# Checks the model of the sync protocol of @devmoods/sync-engine. See
# README.md.
#
# Usage: specs/sync-engine/check.sh [typecheck|test|simulate|verify|liveness]...
# Without arguments, it runs all of them. `verify` and `liveness` need Java
# 17 or newer.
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
      quint typecheck sync.qnt
      quint typecheck sync_test.qnt
      ;;
    test)
      quint test sync_test.qnt --main=sync_test --max-samples=1
      ;;
    simulate)
      quint run sync.qnt \
        --init=simulationInit \
        --invariant=allInvariants \
        --max-samples="$SAMPLES" \
        --max-steps=60 \
        --backend=rust \
        --verbosity=1
      ;;
    verify)
      # Every state that can be reached, within the TLC bounds in sync.qnt
      for init in initSync initFaults initTabs initResets; do
        echo "-- $init"
        quint verify sync.qnt --backend=tlc --init="$init" \
          --invariant=allInvariants
      done
      ;;
    liveness)
      # Every edit arrives and every device syncs, on every fair path
      quint verify sync.qnt --backend=tlc --init=initLiveness \
        --no-invariant --temporal=editsArrive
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
