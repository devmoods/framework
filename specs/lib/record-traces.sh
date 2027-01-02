#!/usr/bin/env bash
# Records runs of the real code for the trace checks: runs the tests with
# each step of the code written to files in <dir>.
#
# Usage: specs/lib/record-traces.sh <dir> <transactions|lifecycle|jobs>...
#
# - transactions: each postgres.transaction(), in transactions/<package>
# - lifecycle: each Pub/Sub backend in pubsub, and each app in resources
# - jobs: each job backend, in jobs/postgres and jobs/redis
#
# The express-extras tests run once for all of them. When a test fails, it
# removes <dir>, as the traces are not complete. It needs Postgres, Redis
# and the packages built, like the tests.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <dir> <transactions|lifecycle|jobs>..." >&2
  exit 2
fi

mkdir -p "$1"
dir="$(cd "$1" && pwd)"
shift

if [ -n "$(ls -A "$dir")" ]; then
  echo "$dir is not empty. Traces of two runs can not be in one folder." >&2
  exit 2
fi

trap 'rm -rf "$dir"' EXIT

cd "$(dirname "$0")/../../packages/@devmoods"

# The express-extras tests: the variables that make them write the traces, and
# the test files that have any. Only those run, so the slow and flaky others
# do not run twice in CI.
variables=()
files=""

# add_files <grep option> <pattern>
add_files() {
  files+="$(cd express-extras && grep "$1" "$2" src --include='*.spec.ts')"$'\n'
}

packages=()

for kind in "$@"; do
  case "$kind" in
    transactions)
      packages=(postgres fate sync-engine postgres-admin)
      variables+=("POSTGRES_TRACE_DIR=$dir/transactions/express-extras")
      # The files that name Postgres or call transaction()
      add_files -rliE 'postgres|transaction\('
      ;;
    lifecycle)
      variables+=("PUBSUB_TRACE_DIR=$dir/pubsub")
      variables+=("RESOURCES_TRACE_DIR=$dir/resources")
      # The files that make a backend or an app
      add_files -rlE 'PostgresEventStreamBackend|RedisEventStreamBackend|PostgresJobBackend|impress\(|createExpressServer\('
      ;;
    jobs)
      variables+=("JOBS_TRACE_DIR=$dir/jobs")
      # The files that make a job backend
      add_files -rlE 'PostgresJobBackend|RedisJobBackend'
      ;;
    *)
      echo "Unknown traces: $kind. Use transactions, lifecycle or jobs." >&2
      exit 2
      ;;
  esac
done

# Bash 3.2 on macOS fails on an empty array without the +
for package in ${packages[@]+"${packages[@]}"}; do
  POSTGRES_TRACE_DIR="$dir/transactions/$package" \
    pnpm --dir "$package" run test --run
done

files="$(sort -u <<<"$files")"
# One argument per file
# shellcheck disable=SC2086
env "${variables[@]}" pnpm --dir express-extras run test --run $files

trap - EXIT
