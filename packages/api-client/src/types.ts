/**
 * Shared request/response types for the api-client.
 *
 * NOTE: Canonical domain DTOs and contracts live in `@pos/contracts`. Once those
 * contracts are populated, the types below should be re-exported / replaced with
 * imports from `@pos/contracts` so a single source of truth is maintained.
 */
import type {
  AuthTokens as ContractsAuthTokens,
} from '@pos/contracts';

export type { ContractsAuthTokens };

/* -------------------------------------------------------------------------- */
/*  Generic envelope / list helpers                                           */
/* -------------------------------------------------------------------------- */

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ApiResponse<T = unknown> {
  data: T;
  readonly ok: boolean;
}

export interface ApiErrorBody {
  code?: string;
  message?: string;
  details?: unknown;
}

export interface SortParam {
  field: string;
  direction: 'asc' | 'desc';
}

/* -------------------------------------------------------------------------- */
/*  Auth DTOs (mirrors @pos/contracts AuthTokens)                              */
/* -------------------------------------------------------------------------- */

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds?: number;
  accessTokenExpiresAt?: string;
  refreshTokenExpiresAt?: string;
  tokenType?: string;
}

export type AuthTokensNullable = AuthTokens | null;

export interface CurrentUser {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
}

/* -------------------------------------------------------------------------- */
/*  Generic paging / query params                                             */
/* -------------------------------------------------------------------------- */

export interface PageQuery {
  page?: number;
  pageSize?: number;
  sort?: SortParam | SortParam[];
}