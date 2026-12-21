import { type Postgres } from '@devmoods/express-extras';
import { type } from 'arktype';

import { createSyncClient } from '../client.js';
import { createSyncEngine, type InferEntities } from '../server.js';

declare const postgres: Postgres;

const engine = createSyncEngine({
  postgres,
  authorize: () => ({ userId: 'alice' }),
  entities: {
    things: {
      table: 'things',
      fields: { name: type('string'), done: type('boolean') },
      readonly: { createdBy: type('string') },
    },
    notes: { table: 'notes', fields: { text: type('string') } },
  },
});

type Entities = InferEntities<typeof engine>;

const client = createSyncClient<Entities>({ name: 'app', url: '/sync' });

describe('InferEntities', () => {
  test('fields are required and readonly fields are optional', () => {
    expectTypeOf<Entities['things']>().toEqualTypeOf<
      { id: string } & { name: string; done: boolean } & {
        createdBy?: string;
      }
    >();
    expectTypeOf<Entities['notes']>().toEqualTypeOf<
      { id: string } & { text: string }
    >();
    expectTypeOf<keyof Entities>().toEqualTypeOf<'things' | 'notes'>();
  });

  test('a readonly field may be missing on a row', () => {
    const thing = client.get('space', 'things', 'id')!;

    expectTypeOf(thing.createdBy).toEqualTypeOf<string | undefined>();

    // @ts-expect-error a row made on this client has no createdBy yet
    const createdBy: string = thing.createdBy;
    void createdBy;
  });
});

describe('the client', () => {
  test('gives the rows of an entity', () => {
    expectTypeOf(client.rows('space', 'notes')).toEqualTypeOf<
      Entities['notes'][]
    >();
    expectTypeOf(client.get('space', 'notes', 'id')).toEqualTypeOf<
      Entities['notes'] | undefined
    >();

    // @ts-expect-error not an entity
    client.rows('space', 'other');
  });

  test('insert needs the fields, but not the id or readonly fields', async () => {
    await client.insert('space', 'things', { name: 'a', done: false });
    await client.insert('space', 'things', {
      id: 'id',
      name: 'a',
      done: false,
      createdBy: 'bob',
    });
    // @ts-expect-error done is missing
    await client.insert('space', 'things', { name: 'a' });
    // @ts-expect-error name is a string
    await client.insert('space', 'things', { name: 1, done: false });
    // @ts-expect-error notes have no name
    await client.insert('space', 'notes', { name: 'a' });
  });

  test('update takes some fields, but not the id', async () => {
    await client.update('space', 'things', 'id', {});
    await client.update('space', 'things', 'id', { done: true });
    // @ts-expect-error the id is not changed
    await client.update('space', 'things', 'id', { id: 'other' });
    // @ts-expect-error done is a boolean
    await client.update('space', 'things', 'id', { done: 'yes' });
  });

  test('mutate gives a typed transaction', async () => {
    const result = await client.mutate('space', (tx) => {
      const note = tx.insert('notes', { text: 'a' });

      expectTypeOf(note).toEqualTypeOf<Entities['notes']>();
      expectTypeOf(tx.update('things', 'id', { done: true })).toEqualTypeOf<
        Entities['things'] | undefined
      >();

      // @ts-expect-error text is missing
      tx.insert('notes', {});
      return note.id;
    });

    expectTypeOf(result).toEqualTypeOf<string>();
  });
});

describe('clear', () => {
  test('clears all spaces, or one', async () => {
    await client.clear();
    await client.clear('space');
  });

  test('refuses an ID that may be undefined, which would clear all', async () => {
    const spaceId = undefined as string | undefined;
    // @ts-expect-error clear(undefined) clears all spaces
    await client.clear(spaceId);
    // @ts-expect-error clear(undefined) clears all spaces
    await client.clear(undefined);
  });
});
