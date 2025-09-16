import { type Connection } from '../../postgres.js';

export async function up(query: Connection['query']) {
  await query('CREATE TABLE baz (id serial primary key)');
  await query('CREATE TABLE foo (id serial primary key)');
}

export async function down(query: Connection['query']) {
  await query('DROP TABLE foo');
  await query('DROP TABLE baz');
}
