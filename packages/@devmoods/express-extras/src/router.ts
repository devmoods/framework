import { type StandardSchemaV1 } from '@standard-schema/spec';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { asyncMiddleware } from './middleware.js';
import { validateStandardSchema, type ValidationSpec } from './validate.js';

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

export type ExtractParams<Path extends string> = Prettify<
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? {
        [K in Param extends `${infer P}?` ? P : Param]: string;
      } & ExtractParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? { [K in Param extends `${infer P}?` ? P : Param]: string }
      : {}
>;

export type TypedRequestHandler<
  Params,
  ResponseBodySchema extends StandardSchemaV1 | undefined,
  RequestBodySchema extends StandardSchemaV1 | undefined,
  RequestQuery extends StandardSchemaV1 | undefined,
  RequestParamsSchema extends StandardSchemaV1 | undefined = undefined,
> = (
  req: Request<
    RequestParamsSchema extends StandardSchemaV1<any>
      ? Prettify<
          Omit<
            Params,
            keyof StandardSchemaV1.InferOutput<RequestParamsSchema>
          > &
            StandardSchemaV1.InferOutput<RequestParamsSchema>
        >
      : Params,
    any,
    RequestBodySchema extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<RequestBodySchema>
      : unknown,
    RequestQuery extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<RequestQuery>
      : Record<string, string | string[]>
  >,
  res: Response<
    ResponseBodySchema extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<ResponseBodySchema>
      : unknown
  >,
  next: NextFunction,
) =>
  | ResponseWrapper<
      ResponseBodySchema extends StandardSchemaV1<any>
        ? StandardSchemaV1.InferOutput<ResponseBodySchema>
        : unknown
    >
  | Promise<
      ResponseWrapper<
        ResponseBodySchema extends StandardSchemaV1<any>
          ? StandardSchemaV1.InferOutput<ResponseBodySchema>
          : unknown
      >
    >;

export class TypedRouter {
  router = Router();

  get<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('get', path, validation, ...(middleware as any));
  }

  post<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('post', path, validation, ...(middleware as any));
  }

  put<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('put', path, validation, ...(middleware as any));
  }

  delete<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('delete', path, validation, ...(middleware as any));
  }

  #handle<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    method: 'get' | 'post' | 'put' | 'delete',
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: RequestHandler[]
  ): this {
    const handler = middleware.pop();
    this.router[method](
      path,
      validateStandardSchema(
        {
          body: validation.request,
          query: validation.query,
          params: validation.params,
          response: validation.response,
        },
        { successStatus: validation.successStatus },
      ),
      ...middleware,
      asyncMiddleware(handler as any),
    );

    return this;
  }

  // Generic like in Express, so handlers from route() are accepted too.
  use<
    Params = Request['params'],
    ResBody = any,
    ReqBody = any,
    ReqQuery = Request['query'],
    Locals extends Record<string, any> = Record<string, any>,
  >(
    ...middleware: RequestHandler<Params, ResBody, ReqBody, ReqQuery, Locals>[]
  ): this;
  use<
    Params = Request['params'],
    ResBody = any,
    ReqBody = any,
    ReqQuery = Request['query'],
    Locals extends Record<string, any> = Record<string, any>,
  >(
    path: string,
    ...middleware: RequestHandler<Params, ResBody, ReqBody, ReqQuery, Locals>[]
  ): this;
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
