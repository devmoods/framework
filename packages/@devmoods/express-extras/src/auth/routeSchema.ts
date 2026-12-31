import { jsonSchema, type ValidationSchema } from '../validate.js';

/** Compile once, when the first router uses this provider. */
export function routeSchema<Input>(schema: ValidationSchema) {
  let compiled: ReturnType<typeof jsonSchema<Input>> | undefined;
  return () => (compiled ??= jsonSchema<Input>(schema));
}
