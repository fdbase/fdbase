/**
 * @fdbase/api-client — Single-source OpenAPI 3.1 TypeScript DTO & path contracts.
 *
 * Generated from `docs/openapi.json` via `node tools/generate-api-client.mjs`.
 * Zero runtime dependencies; compatible with `apps/web` (Vite/tsc) and `apps/NSH` (tsc/nsh check).
 */

import type { OpenApiPath, OpenApiPaths } from './generated/paths';

export type * from './generated/schemas';
export type * from './generated/paths';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options';

export type PathsWithMethod<M extends HttpMethod> = {
  [P in OpenApiPath]: M extends keyof OpenApiPaths[P] ? P : never;
}[OpenApiPath];

export type OperationOf<
  P extends OpenApiPath,
  M extends keyof OpenApiPaths[P],
> = OpenApiPaths[P][M];

export type ResponseOf<
  P extends OpenApiPath,
  M extends keyof OpenApiPaths[P],
> = OpenApiPaths[P][M] extends { response: infer R } ? R : never;

export type RequestBodyOf<
  P extends OpenApiPath,
  M extends keyof OpenApiPaths[P],
> = 'body' extends keyof OpenApiPaths[P][M]
  ? Exclude<OpenApiPaths[P][M]['body'], undefined>
  : never;

export type QueryOf<
  P extends OpenApiPath,
  M extends keyof OpenApiPaths[P],
> = 'query' extends keyof OpenApiPaths[P][M]
  ? Exclude<OpenApiPaths[P][M]['query'], undefined>
  : never;

export type PathParamsOf<
  P extends OpenApiPath,
  M extends keyof OpenApiPaths[P],
> = 'pathParams' extends keyof OpenApiPaths[P][M]
  ? Exclude<OpenApiPaths[P][M]['pathParams'], undefined>
  : never;
