#!/usr/bin/env bash
# Checks runs of the real code against the models of postgres.transaction(),
# the Pub/Sub sessions, the resources of the app and the job backends. The
# same as `check.sh traces` in each of the three folders, but it runs the
# tests once for all of them. CI runs it.
#
# Usage: specs/check-traces.sh
#
# It needs Postgres, Redis and the packages built, like the tests.
set -euo pipefail

cd "$(dirname "$0")"

TRACES_DIR="$(mktemp -d)"
export TRACES_DIR

lib/record-traces.sh "$TRACES_DIR" transactions lifecycle jobs || {
  rm -rf "$TRACES_DIR"
  exit 1
}

# When a check fails, it says where the traces are, so they stay
for model in postgres-transactions lifecycle jobs; do
  echo "== $model"
  "$model/check.sh" traces
done

rm -rf "$TRACES_DIR"
