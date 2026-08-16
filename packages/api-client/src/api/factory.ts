/**
 * Generic factory to build typed domain API modules from the core client.
 * Each domain module is created with a resource path prefix.
 */
import type { ApiClient, RequestConfig } from '../client';

export type PathBuilder =
  | string
  | ((id?: string) => string);

export function withPath(prefix: string, id?: string | number): string {
  const base = prefix.replace(/\/+$/, '');
  return id === undefined ? base : `${base}/${encodeURIComponent(String(id))}`;
}

export interface CrudApi<T, CreateInput, UpdateInput, Query> {
  list: (query?: Query) => Promise<{ items: T[]; total: number }>;
  get: (id: string) => Promise<T>;
  create: (input: CreateInput) => Promise<T>;
  update: (id: string, input: UpdateInput) => Promise<T>;
  remove: (id: string) => Promise<void>;
}

export function createCrudApi<T, CreateInput, UpdateInput, Query>(
  client: ApiClient,
  prefix: string
): CrudApi<T, CreateInput, UpdateInput, Query> {
  return {
    list: (query) =>
      client.get<{ items: T[]; total: number }>(prefix, { query: query as RequestConfig['query'] }),
    get: (id) => client.get<T>(withPath(prefix, id)),
    create: (input) => client.post<T>(prefix, input),
    update: (id, input) => client.patch<T>(withPath(prefix, id), input),
    remove: (id) => client.delete<void>(withPath(prefix, id)),
  };
}

export interface ApiContext {
  client: ApiClient;
}
