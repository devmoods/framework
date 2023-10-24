export NODE_ENV=test
export DOTENV_CONFIG_PATH=.env.test

dropdb express_extras_test --if-exists
dropdb express_extras_migrations --if-exists
dropdb express_extras_example --if-exists

createdb express_extras_test
createdb express_extras_migrations
createdb express_extras_example

psql -c 'DROP DATABASE IF EXISTS express_extras_test'
psql -c 'DROP DATABASE IF EXISTS express_extras_migrations'
psql -c 'DROP DATABASE IF EXISTS express_extras_example'

psql -c 'CREATE DATABASE express_extras_test';
psql -c 'CREATE DATABASE express_extras_migrations';
psql -c 'CREATE DATABASE express_extras_example';


node_modules/.bin/vitest $@