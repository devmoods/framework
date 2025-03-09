import { standardValidate, ValidationError } from '@devmoods/fetch';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import _Ajv, { type ErrorObject, type Options } from 'ajv';
import { Type } from 'arktype';
import {
  type NextFunction,
  type RequestHandler,
  type Request,
  type Response,
} from 'express';

import { BadRequest } from './errors.js';

const Ajv = _Ajv as unknown as typeof _Ajv.default;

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
    }
  | boolean;

type AnySchema = Type | ValidationSchema;

const toValidationSchema = (schema: AnySchema) => {
  if (schema instanceof Type) {
    return schema.toJsonSchema() as ValidationSchema;
  }
  return schema;
};

export function validateBody(schema: AnySchema): RequestHandler {
  schema = toValidationSchema(schema);
  const validate = compileValidateSchema(schema);
  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const result = validate(req.body);
    if (!result.isValid) {
      return next(BadRequest({ body: result.errors }));
    }
    next();
  };

  middleware.metadata = { bodySchema: schema };

  return middleware;
}

export function validateQuery(schema: AnySchema): RequestHandler {
  schema = toValidationSchema(schema);
  const validate = compileValidateSchema(schema, { coerceTypes: true });

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const result = validate(req.query);
    if (!result.isValid) {
      return next(BadRequest({ query: result.errors }));
    }
    next();
  };

  middleware.metadata = { querySchema: schema };

  return middleware;
}

export function validateParams(schema: AnySchema): RequestHandler {
  schema = toValidationSchema(schema);
  const validate = compileValidateSchema(schema, { coerceTypes: true });

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const result = validate(req.params);
    if (!result.isValid) {
      return next(BadRequest({ params: result.errors }));
    }
    next();
  };

  middleware.metadata = { paramsSchema: schema };

  return middleware;
}

export type ValidationResult =
  | {
      isValid: true;
      errors: null;
    }
  | {
      isValid: false;
      errors: { [key: string]: any };
    };

function createAjv(options: Options) {
  const ajv = new Ajv({
    allErrors: true,
    validateFormats: false,
    ...options,
  });
  ajv.addKeyword('$enumNames');
  ajv.addKeyword('$bitiforms');
  ajv.addKeyword('$forms');
  return ajv;
}

export function compileValidateSchema(
  schema: ValidationSchema,
  options: Options = {},
) {
  const ajv = createAjv(options);

  const validate = ajv.compile(schema);

  return (data: unknown) => {
    const valid = validate(data);
    if (valid) {
      return {
        isValid: true,
        errors: null,
      } as const;
    }

    const errors = transformAjvErrors(validate.errors);
    validate.errors = null;

    return {
      isValid: false,
      errors,
    } as const;
  };
}

export function validateSchema(
  data: any,
  schema: AnySchema,
  options: Options = {},
): ValidationResult {
  schema = toValidationSchema(schema);
  const ajv = createAjv(options);

  const valid = ajv.validate(schema, data);

  if (valid) {
    return {
      isValid: true,
      errors: null,
    };
  }

  const errors = transformAjvErrors(ajv.errors);
  ajv.errors = null;

  return {
    isValid: false,
    errors,
  };
}

function transformAjvErrors(errors: ErrorObject[] | null | undefined) {
  /* c8 ignore next 3 */
  if (errors == null) {
    return {};
  }

  return errors
    .map((error) => {
      const { instancePath, keyword, params } = error;
      const property = instancePath || '/';

      const messageWithArgs = { message: `errors.${keyword}`, args: params };
      return [property, messageWithArgs] as const;
    })
    .reduce<{ [key: string]: any[] }>((result, item) => {
      const [key, value] = item;
      if (Array.isArray(result[key])) {
        result[key].push(value);
      } else {
        result[key] = [value];
      }
      return result;
    }, {});
}

export interface ValidationSpec<
  RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
  ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
  RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
> {
  request?: RequestBodySchema;
  response?: ResponseBodySchema;
  query?: RequestQuerySchema;
}

export function validateStandardSchema<
  RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
  ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
  RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
>(
  spec: ValidationSpec<
    RequestBodySchema,
    ResponseBodySchema,
    RequestQuerySchema
  >,
) {
  const middleware = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      if (spec.request) {
        await standardValidate(spec.request, req.body);
      }
    } catch (error) {
      const issues =
        error instanceof ValidationError
          ? error.issues.map((issue) => issue.message)
          : [];
      return next(BadRequest({ body: issues }));
    }

    try {
      if (spec.query) {
        await standardValidate(spec.query, req.query);
      }
    } catch (error) {
      const issues =
        error instanceof ValidationError
          ? error.issues.map((issue) => issue.message)
          : [];
      return next(BadRequest({ query: issues }));
    }

    next();
  };

  middleware.metadata = { schema: spec };

  return middleware;
}
