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

type ParamEntry<Param extends string> = Param extends `${infer P}?`
  ? { [K in P]?: string }
  : { [K in Param]: string };

export type ExtractParams<Path extends string> = Prettify<
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? ParamEntry<Param> & ExtractParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? ParamEntry<Param>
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

type AnyRequestHandler = RequestHandler<any, any, any, any, any>;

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

  use(...middleware: RequestHandler[]): this;
  use(path: string, ...middleware: RequestHandler[]): this;
  // Handlers with other params or query, like the ones from route().
  use(...middleware: AnyRequestHandler[]): this;
  use(path: string, ...middleware: AnyRequestHandler[]): this;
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
