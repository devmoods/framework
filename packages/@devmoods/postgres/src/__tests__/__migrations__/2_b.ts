export function up(query: any) {
  return query(
    'CREATE TABLE test_b (id serial primary key, name varchar(255))',
  );
}

export function down(query: any) {
  return query('DROP TABLE test_b');
}
