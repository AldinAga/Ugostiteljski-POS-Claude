/**
 * Pagination Types
 *
 * Cursor-based pagination for list endpoints.
 * Cursors are opaque strings that encode the pagination position.
 */

/**
 * Pagination cursor - opaque string encoding position
 */
export type Cursor = string;

/**
 * Page direction
 */
export type PageDirection = 'forward' | 'backward';

/**
 * Pagination parameters for requests
 */
export interface PaginationParams {
  readonly limit: number;
  readonly cursor?: Cursor;
  readonly direction?: PageDirection;
}

/**
 * Pagination metadata in responses
 */
export interface PaginationInfo {
  readonly has_more: boolean;
  readonly next_cursor?: Cursor;
  readonly previous_cursor?: Cursor;
  readonly total_count?: number;
}

/**
 * Paginated response wrapper
 */
export interface PaginatedResponse<T> {
  readonly items: readonly T[];
  readonly pagination: PaginationInfo;
}

/**
 * Default page size limits
 */
export const PAGINATION_LIMITS = {
  DEFAULT: 20,
  MIN: 1,
  MAX: 100,
} as const;

/**
 * Creates pagination parameters with defaults
 */
export function createPaginationParams(params?: Partial<PaginationParams>): PaginationParams {
  const limit = Math.min(
    Math.max(params?.limit ?? PAGINATION_LIMITS.DEFAULT, PAGINATION_LIMITS.MIN),
    PAGINATION_LIMITS.MAX
  );
  return Object.freeze({
    limit,
    cursor: params?.cursor,
    direction: params?.direction ?? 'forward',
  });
}

/**
 * Creates a paginated response
 */
export function createPaginatedResponse<T>(
  items: readonly T[],
  options: {
    hasMore: boolean;
    nextCursor?: Cursor;
    previousCursor?: Cursor;
    totalCount?: number;
  }
): PaginatedResponse<T> {
  return Object.freeze({
    items: Object.freeze([...items]),
    pagination: Object.freeze({
      has_more: options.hasMore,
      next_cursor: options.nextCursor,
      previous_cursor: options.previousCursor,
      total_count: options.totalCount,
    }),
  });
}

/**
 * Encodes a cursor from a record
 * Cursor format: base64(JSON.stringify({ field, value, direction }))
 */
export function encodeCursor(data: {
  field: string;
  value: string | number;
  direction: PageDirection;
}): Cursor {
  const json = JSON.stringify(data);
  return Buffer.from(json, 'utf-8').toString('base64url');
}

/**
 * Decodes a cursor to its components
 */
export function decodeCursor(cursor: Cursor): {
  field: string;
  value: string | number;
  direction: PageDirection;
} | null {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf-8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Validates pagination parameters
 */
export function validatePaginationParams(params: PaginationParams): string | null {
  if (params.limit < PAGINATION_LIMITS.MIN) {
    return `Limit must be at least ${PAGINATION_LIMITS.MIN}`;
  }
  if (params.limit > PAGINATION_LIMITS.MAX) {
    return `Limit must not exceed ${PAGINATION_LIMITS.MAX}`;
  }
  if (params.cursor) {
    const decoded = decodeCursor(params.cursor);
    if (!decoded) {
      return 'Invalid cursor format';
    }
  }
  return null;
}
