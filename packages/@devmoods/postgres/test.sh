#!/bin/bash
set -e

export POSTGRES_URL="postgresql://localhost:5432/express_extras_test"
export LOG_SQL=false

vitest run $@