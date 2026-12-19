#!/usr/bin/env bash
# Checks the SMT (Z3) proofs of the CSRF check, trustProxy and the Redis Lua
# scripts. See README.md.
#
# Usage: specs/smt/check.sh [typecheck|prove|conformance]...
# Without arguments, it runs typecheck and prove: they need no services.
# `conformance` needs the packages built (pnpm run build) and Redis at
# REDIS_URL, like the tests.
set -euo pipefail

cd "$(dirname "$0")"

run_step() {
  case "$1" in
    typecheck)
      ../../node_modules/.bin/tsc -p tsconfig.json
      ;;
    prove | conformance)
      node check.ts "$1"
      ;;
    *)
      echo "Unknown step: $1. Use typecheck, prove or conformance." >&2
      exit 2
      ;;
  esac
}

if [ "$#" -eq 0 ]; then
  set -- typecheck prove
fi
for step in "$@"; do
  echo "== $step"
  run_step "$step"
done
