/**
 * Client mirror of cloud-api's `CentralPaginationQueryDto`
 * (apps/cloud-api/src/modules/central-admin/central-admin.dto.ts).
 *
 * The server validates `page` with `@IsInt() @Min(1)` and `pageSize` with
 * `@IsInt() @Min(1) @Max(200)`, so anything non-integer, < 1, or > 200 is
 * rejected with a 400 before it ever reaches a service. Every value this app
 * puts on the wire goes through `clampPage`/`clampPageSize` first, so the
 * client can never produce a request the DTO refuses.
 */

export const MIN_PAGE = 1;
export const MIN_PAGE_SIZE = 1;
/** `@Max(200)` on CentralPaginationQueryDto.pageSize. */
export const MAX_PAGE_SIZE = 200;
/** The service default when `pageSize` is omitted (`params.pageSize ?? 50`). */
export const DEFAULT_PAGE_SIZE = 50;

/**
 * Rows the central-admin list screens request per page. Passed through
 * `Math.min` against `MAX_PAGE_SIZE` so this constant can never be edited into
 * a value the server's `@Max(200)` would reject with a 400.
 */
export const LIST_PAGE_SIZE = Math.min(25, MAX_PAGE_SIZE);

export interface PaginationParams {
  page?: number;
  pageSize?: number;
}

export function clampPage(page?: number): number {
  if (!Number.isFinite(page)) return MIN_PAGE;
  return Math.max(MIN_PAGE, Math.floor(page as number));
}

export function clampPageSize(pageSize?: number): number {
  if (!Number.isFinite(pageSize)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.floor(pageSize as number)));
}

/**
 * Builds the `?page=&pageSize=` (plus any extra) query string for a `/central/*`
 * list endpoint. Both pagination values are always sent and always clamped;
 * extra entries with an empty/undefined value are dropped.
 */
export function buildListQuery(
  params: PaginationParams = {},
  extra: Record<string, string | undefined> = {},
): string {
  const search = new URLSearchParams();
  search.set('page', String(clampPage(params.page)));
  search.set('pageSize', String(clampPageSize(params.pageSize)));
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== '') search.set(key, value);
  }
  return `?${search.toString()}`;
}
