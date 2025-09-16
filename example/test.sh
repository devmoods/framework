export NODE_ENV=test
export DOTENV_CONFIG_PATH=.env.test

psql -c 'DROP DATABASE IF EXISTS express_extras_example_app_test'
psql -c 'CREATE DATABASE express_extras_example_app_test';


../node_modules/.bin/vitest $@