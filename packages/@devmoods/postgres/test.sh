#!/bin/bash
set -e

psql -c 'DROP DATABASE IF EXISTS express_extras_test'
psql -c 'DROP DATABASE IF EXISTS express_extras_migrations'

psql -c 'CREATE DATABASE express_extras_test';
psql -c 'CREATE DATABASE express_extras_migrations';

export POSTGRES_URL="postgresql://localhost:5432/express_extras_test"
export LOG_SQL=false

vitest run $@