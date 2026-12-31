import { createRequire } from 'node:module';

import type * as AjvModule from 'ajv';

import { standardValidate, ValidationError } from '@devmoods/fetch';
import { type StandardSchemaV1 } from '@standard-schema/spec';

import { BadRequest } from './errors.js';
import {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from './http/types.js';

export type ValidationSchema =
  | {
      type?:
        | 'string'
        | 'number'
        | 'integer'
        | 'boolean'
        | 'array'
        | 'object'
        | 'null';
      format?: string;
      minimum?: number;
      maximum?: number;
      minItems?: number;
      maxItems?: number;
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      enum?: unknown[];
      contains?: ValidationSchema;
      const?: any;
      properties?: { [key: string]: ValidationSchema };
      items?: ValidationSchema;
      required?: string[];
      allOf?: ValidationSchema[];
      anyOf?: ValidationSchema[];
      oneOf?: ValidationSchema[];
      if?: ValidationSchema;
      then?: ValidationSchema;
      else?: ValidationSchema;
      title?: string;
      description?: string;
      /** Like `$id`, `$ref`, `$defs`, or a keyword in `jsonSchema()` options */
      [keyword: `$${string}`]: unknown;
    }
  | boolean;

type LegacyCompatibleSchema = ValidationSchema | StandardSchemaV1;

function toStandardSchema(schema: LegacyCompatibleSchema): StandardSchemaV1 {
  if (
    typeof schema === 'boolean' ||
    (typeof schema === 'object' && schema != null && !('~standard' in schema))
  ) {
    return jsonSchema(schema);
  }

  return schema;
}

export function validateBody(schema: LegacyCompatibleSchema): RequestHandler {
  return validateStandardSchema({ body: toStandardSchema(schema) });
}

export function validateQuery(schema: LegacyCompatibleSchema): RequestHandler {
  return validateStandardSchema({ query: toStandardSchema(schema) });
}

export function validateParams(schema: LegacyCompatibleSchema): RequestHandler {
  return validateStandardSchema({ params: toStandardSchema(schema) });
}

type ValidationErrors<Field extends string = string> = Record<Field, string[]>;

export type ValidationResult =
  | {
      isValid: true;
      errors: null;
      /**
       * The parsed value, with any defaults and transforms applied.
       */
      value: unknown;
    }
  | {
      isValid: false;
      errors: ValidationErrors;
    };

export interface ValidationSpec<
  RequestBodySchema extends StandardSchemaV1 | undefined = undefined,
  ResponseBodySchema extends StandardSchemaV1 | undefined = undefined,
  RequestQuerySchema extends StandardSchemaV1 | undefined = undefined,
  RequestParamsSchema extends StandardSchemaV1 | undefined = undefined,
> {
  /**
   * Standard schema describing the HTTP request body.
   */
  request?: RequestBodySchema;

  /**
   * Standard schema describing the return HTTP response body.
   */
  response?: ResponseBodySchema;

  /**
   * Schema describing the shape of the `query` parameters.
   * All values should be strings.
   */
  query?: RequestQuerySchema;

  /**
   * Schema describing the shape of the `params` parameters.
   */
  params?: RequestParamsSchema;

  /**
   * Expected success HTTP status code for this route (e.g., 200, 201, 204).
   * Used by documentation generators to infer correct response code.
   */
  successStatus?: number;
}

function formatIssuePath(
  path: StandardSchemaV1.Issue['path'] | string,
): string {
  if (typeof path === 'string') {
    return path || '/';
  }
  if (!Array.isArray(path) || path.length === 0) {
    return '/';
  }
  return path
    .map((segment) =>
      typeof segment === 'object' && segment !== null && 'key' in segment
        ? String(segment.key)
        : String(segment),
    )
    .join('.');
}

export async function validateSchema(
  data: unknown,
  schema: StandardSchemaV1,
): Promise<ValidationResult> {
  let parsed: unknown;
  try {
    parsed = await standardValidate(schema, data);
  } catch (error) {
    if (!(error instanceof ValidationError)) {
      throw error;
    }

    const errors: ValidationErrors = {};

    for (const issue of error.issues) {
      const key = formatIssuePath(issue.path);
      if (Object.hasOwn(errors, key)) {
        errors[key].push(issue.message);
      } else {
        Object.defineProperty(errors, key, {
          value: [issue.message],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    return {
      isValid: false,
      errors,
    };
  }

  return { isValid: true, errors: null, value: parsed };
}

export interface ValidateStandardSchemaMiddleware extends RequestHandler {
  metadata: {
    bodySchema?: ValidationSchema;
    querySchema?: ValidationSchema;
    paramsSchema?: ValidationSchema;
    responseSchema?: ValidationSchema;
    successStatus?: number;
  };
}

export function validateStandardSchema(
  schemas: {
    query?: StandardSchemaV1;
    body?: StandardSchemaV1;
    params?: StandardSchemaV1;
    response?: StandardSchemaV1;
  },
  extraMetadata?: {
    successStatus?: number;
  },
): ValidateStandardSchemaMiddleware {
  const middleware: ValidateStandardSchemaMiddleware = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      if (extraMetadata?.successStatus != null) {
        // @ts-expect-error custom value
        req.__successStatus = extraMetadata.successStatus;
      }
      for (const key of ['params', 'query', 'body'] as const) {
        const schema = schemas[key];
        if (schema) {
          const result = await validateSchema(req[key], schema);
          if (!result.isValid) {
            return next(BadRequest({ [key]: result.errors }));
          }
          // Pass the parsed value on, so handlers get what the schema output
          // type says. Not req[key] = value: req.query is a getter with no
          // setter in Express, so it can only be replaced like this.
          Object.defineProperty(req, key, {
            value: result.value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }

      next();
    } catch (error) {
      /* v8 ignore next -- @preserve */
      next(error);
    }
  };

  const metadata: {
    bodySchema?: ValidationSchema;
    querySchema?: ValidationSchema;
    paramsSchema?: ValidationSchema;
    responseSchema?: ValidationSchema;
    successStatus?: number;
  } = {};

  if (schemas.body) {
    metadata.bodySchema = toJsonSchema(schemas.body);
  }
  if (schemas.query) {
    metadata.querySchema = toJsonSchema(schemas.query);
  }
  if (schemas.params) {
    metadata.paramsSchema = toJsonSchema(schemas.params);
  }
  if (schemas.response) {
    metadata.responseSchema = toOutputJsonSchema(schemas.response);
  }

  Object.assign(metadata, extraMetadata);

  middleware.metadata = metadata;
  Object.defineProperty(middleware, 'name', {
    value: validateStandardSchema.name,
  });

  return middleware;
}

/**
 * Builds documentation metadata on a best-effort basis. Schemas that can't be
 * represented as JSON Schema must not crash route registration.
 */
function toJsonSchema<Input>(
  standardSchema: StandardSchemaV1<Input>,
): ValidationSchema {
  if (
    'toJsonSchema' in standardSchema &&
    typeof standardSchema.toJsonSchema === 'function'
  ) {
    try {
      // ArkType: describe the input side of morphs, defaults and narrows.
      return standardSchema.toJsonSchema({
        fallback: {
          morph: (ctx: { base: unknown }) => ctx.base,
          defaultValue: (ctx: { base: unknown }) => ctx.base,
          predicate: (ctx: { base: unknown }) => ctx.base,
        },
      }) as ValidationSchema;
    } catch {
      return {};
    }
  }

  return fromStandardJsonSchema(standardSchema, 'input') ?? {};
}

/**
 * Response schemas describe what the handler returns, so document the output
 * side of morphs instead of the input.
 */
function toOutputJsonSchema<Input>(
  standardSchema: StandardSchemaV1<Input>,
): ValidationSchema {
  return (
    fromStandardJsonSchema(standardSchema, 'output') ??
    toJsonSchema(standardSchema)
  );
}

/**
 * Standard JSON Schema (`~standard.jsonSchema`), like in Zod 4 and Valibot.
 * Gives `undefined` when the schema does not have it.
 */
function fromStandardJsonSchema<Input>(
  standardSchema: StandardSchemaV1<Input>,
  side: 'input' | 'output',
): ValidationSchema | undefined {
  const converter = (
    standardSchema['~standard'] as {
      jsonSchema?: Partial<
        Record<
          'input' | 'output',
          (options: { target: string }) => Record<string, unknown>
        >
      >;
    }
  ).jsonSchema;

  if (typeof converter?.[side] !== 'function') {
    return undefined;
  }

  try {
    return converter[side]({ target: 'draft-2020-12' }) as ValidationSchema;
  } catch {
    return {};
  }
}

function transformAjvErrors(
  errors: AjvModule.ErrorObject[] | null | undefined,
): StandardSchemaV1.Issue[] {
  /* v8 ignore next -- @preserve */
  if (errors == null) {
    return [];
  }

  return errors.map((error) => {
    const { instancePath, keyword } = error;
    const property = instancePath || '/';
    return { path: [property], message: keyword };
  });
}

type WithJsonSchema<T> = T & {
  toJsonSchema: () => ValidationSchema;
};

export interface JsonSchemaOptions {
  /**
   * Keywords that Ajv does not know, like `$enumNames`. They only describe the
   * schema, and do not change what is valid. Without them, a schema with such
   * a keyword throws.
   */
  keywords?: readonly string[];
}

// jsonSchema() compiles synchronously. Load Ajv on its first call.
let Ajv: typeof AjvModule.Ajv;

function createAjv(keywords: readonly string[]) {
  Ajv ??= createRequire(import.meta.url)('ajv');
  const ajv = new Ajv({
    allErrors: true,
    validateFormats: false,
    coerceTypes: true,
    // A `$id` is not added to the instance, so two schemas with the same
    // `$id` both compile, and one can not `$ref` the other
    addUsedSchema: false,
  });

  for (const keyword of keywords) {
    ajv.addKeyword(keyword);
  }
  return ajv;
}

/** One Ajv for each set of keywords, shared by the schemas that use it. */
const sharedAjv = new Map<string, AjvModule.Ajv>();

function compileJsonSchema(schema: ValidationSchema, keywords: string[]) {
  const key = JSON.stringify(keywords);
  let ajv = sharedAjv.get(key);
  if (!ajv) {
    ajv = createAjv(keywords);
    sharedAjv.set(key, ajv);
  }

  return ajv.compile(schema);
}

/**
 * Make each schema once, like at the top of a module: the compiled schema is
 * kept as long as the process runs.
 */
export function jsonSchema<Input>(
  schema: ValidationSchema,
  { keywords = [] }: JsonSchemaOptions = {},
): WithJsonSchema<StandardSchemaV1<Input>> {
  const validate = compileJsonSchema(schema, [...new Set(keywords)].sort());

  return {
    toJsonSchema() {
      return schema;
    },
    '~standard': {
      version: 1,
      vendor: 'devmoods-ajv',
      validate(value) {
        const valid = validate(value);
        if (valid) {
          return { value } as StandardSchemaV1.SuccessResult<Input>;
        }

        const issues = transformAjvErrors(validate.errors);
        validate.errors = null;

        return { issues } as StandardSchemaV1.FailureResult;
      },
    },
  };
}
