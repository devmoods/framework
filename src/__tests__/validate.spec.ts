import { expect, test } from 'vitest';

import { type ValidationSchema, validateSchema } from '../validate.js';

const schema: ValidationSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
    },
    email: {
      type: 'string',
      minLength: 3,
      pattern: '^(.+)@(.+)$',
    },
    specialNeeds: {
      type: 'boolean',
    },
  },
  if: {
    properties: {
      specialNeeds: {
        const: true,
      },
    },
  },
  then: {
    type: 'object',
    properties: {
      needs: {
        type: 'object',
        properties: {
          a: { type: 'string' },
          b: { type: 'boolean' },
          c: { type: 'integer' },
        },
        required: ['a', 'b', 'c'],
      },
    },
    required: ['needs'],
  },
  required: ['name', 'specialNeeds'],
};

test('validateSchema', () => {
  expect(
    validateSchema(
      {
        name: undefined,
        email: 'a',
        specialNeeds: true,
        needs: {
          a: null,
        },
      },
      schema,
    ).isValid,
  ).toEqual(false);
});

test('validateSchema simple', () => {
  expect(validateSchema(1, { type: 'number' })).toEqual({
    errors: null,
    isValid: true,
  });

  expect(validateSchema(1, { type: 'number', minimum: 2 })).toEqual({
    errors: {
      '/': [
        {
          args: { comparison: '>=', limit: 2 },
          message: 'errors.minimum',
        },
      ],
    },
    isValid: false,
  });
});
