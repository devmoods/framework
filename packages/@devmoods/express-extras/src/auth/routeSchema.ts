import { jsonSchema, type ValidationSchema } from '../validate.js';

/** Compile once, when the first router uses this provider. */
export function routeSchema<Input>(schema: ValidationSchema) {
  let compiled: ReturnType<typeof jsonSchema<Input>> | undefined;
  return () => (compiled ??= jsonSchema<Input>(schema));
}

/** What `createTokenResponse()` sends. */
export const getTokenResponseSchema = routeSchema<{ token: string }>({
  type: 'object',
  properties: { token: { type: 'string' } },
  required: ['token'],
});

/** For a route that has sent a code by email. */
export const getChallengeResponseSchema = routeSchema<{ challengeId: string }>({
  type: 'object',
  properties: { challengeId: { type: 'string' } },
  required: ['challengeId'],
});
