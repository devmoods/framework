import { standardValidate, ValidationError } from '@devmoods/fetch';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { BadRequest } from './errors.js';
import { asyncMiddleware } from './middleware.js';

type ResponseHeaders = Record<string, string>;

type HttpResponseCode = number;

type ResponseWrapper<TResponseBody> =
  | TResponseBody
  | TResponseBody[]
  | HttpResponseCode
  | [HttpResponseCode, TResponseBody]
  | [HttpResponseCode, TResponseBody, ResponseHeaders];

type Prettify<T> = {
  [K in keyof T]: T[K];
} & {};

type ExtractParams<Path extends string> = Prettify<
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? {
        [K in Param extends `${infer P}?` ? P : Param]: string;
      } & ExtractParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? { [K in Param extends `${infer P}?` ? P : Param]: string }
      : {}
>;

interface ValidationSpec<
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

export class TypedRouter {
  router = Router();

  get<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema
    > = {},
    ...middleware: RequestHandler[]
  ) {
    return this.#handle('get', path, validation, ...middleware);
  }

  post<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema
    > = {},
    ...middleware: RequestHandler[]
  ) {
    return this.#handle('post', path, validation, ...middleware);
  }

  put<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema
    > = {},
    ...middleware: RequestHandler[]
  ) {
    return this.#handle('put', path, validation, ...middleware);
  }

  delete<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema
    > = {},
    ...middleware: RequestHandler[]
  ) {
    return this.#handle('delete', path, validation, ...middleware);
  }

  #handle<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    method: 'get' | 'post' | 'put' | 'delete',
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema
    >,
    ...middleware: RequestHandler[]
  ) {
    type ResponseBody =
      ResponseBodySchema extends StandardSchemaV1<any>
        ? StandardSchemaV1.InferOutput<ResponseBodySchema>
        : unknown;

    return (
      handler: (
        req: Request<
          ExtractParams<Path>,
          ResponseBodySchema extends StandardSchemaV1<any>
            ? StandardSchemaV1.InferOutput<ResponseBodySchema>
            : unknown,
          RequestBodySchema extends StandardSchemaV1<any>
            ? StandardSchemaV1.InferOutput<RequestBodySchema>
            : unknown,
          RequestQuerySchema extends StandardSchemaV1<any>
            ? StandardSchemaV1.InferOutput<RequestQuerySchema>
            : Record<string, string | string[]>
        >,
        res: Response<ResponseBody>,
        next: NextFunction,
      ) =>
        | ResponseWrapper<ResponseBody>
        | Promise<ResponseWrapper<ResponseBody>>,
    ) => {
      this.router[method](
        path,
        validateStandardSchema(validation),
        ...middleware,
        asyncMiddleware(handler as any),
      );
    };
  }

  use(...middleware: RequestHandler[]): this;
  use(...middleware: [string, ...RequestHandler[]]): this;
  use(...middleware: [string | RequestHandler, ...RequestHandler[]]): this {
    this.router.use(...(middleware as any));
    return this;
  }

  getRouter() {
    return this.router;
  }
}

export function createRouter() {
  return new TypedRouter();
}
