export NODE_ENV=test
export DOTENV_CONFIG_PATH=.env.test

dropdb express_extras_test --if-exists
dropdb express_extras_migrations --if-exists

createdb express_extras_test
createdb express_extras_migrations

node_modules/.bin/vitest $@