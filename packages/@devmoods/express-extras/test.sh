export NODE_ENV=test
export DOTENV_CONFIG_PATH=.env.test

psql -c 'DROP DATABASE IF EXISTS express_extras_test'
psql -c 'DROP DATABASE IF EXISTS express_extras_migrations'
psql -c 'DROP DATABASE IF EXISTS express_extras_example'

psql -c 'CREATE DATABASE express_extras_test';
psql -c 'CREATE DATABASE express_extras_migrations';
psql -c 'CREATE DATABASE express_extras_example';


node_modules/.bin/vitest $@