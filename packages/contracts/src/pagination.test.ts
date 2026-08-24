import { describe, expect, it } from 'vitest';
import {
  PAGINATION_LIMITS,
  createPaginatedResponse,
  createPaginationParams,
  decodeCursor,
  encodeCursor,
  validatePaginationParams,
} from './pagination';

/**
 * Contract tests for cursor pagination.
 *
 * Two separate contracts live in this file and both have already been broken
 * once in this codebase's history in spirit:
 *
 *   1. The RESPONSE SHAPE. `{ items, pagination }` is what every list endpoint
 *      returns. A `GET /notifications` in this repo changed from a bare array
 *      to a paged envelope while a client was being written against the array,
 *      and nothing caught it until integration. The shape assertions below are
 *      the cheap thing that would have.
 *   2. The CURSOR CODEC. Cursors are opaque to clients and are handed straight
 *      back to the server on the next page. Encoder and decoder therefore have
 *      to stay inverses across a deploy where only one side has rolled out.
 */

describe('PAGINATION_LIMITS', () => {
  it('publishes the exact limits every list endpoint is built around', () => {
    // Clients send `limit` and size their virtual lists on MAX. Raising MAX is
    // a server capacity decision; lowering it silently truncates pages that
    // clients believe they asked for in full.
    expect(PAGINATION_LIMITS).toEqual({ DEFAULT: 20, MIN: 1, MAX: 100 });
  });
});

describe('createPaginationParams', () => {
  it('defaults to DEFAULT limit and forward direction', () => {
    const params = createPaginationParams();
    expect(params.limit).toBe(PAGINATION_LIMITS.DEFAULT);
    // 'forward' is the string that goes into the cursor and is compared on the
    // way back out. Renaming the direction literals to 'next'/'prev' would
    // invalidate every cursor already held by a live client.
    expect(params.direction).toBe('forward');
    expect(params.cursor).toBeUndefined();
  });

  it('clamps a hostile or careless limit into range instead of trusting it', () => {
    // `?limit=100000` from a client must not turn into an unbounded query.
    expect(createPaginationParams({ limit: 100_000 }).limit).toBe(PAGINATION_LIMITS.MAX);
    expect(createPaginationParams({ limit: 0 }).limit).toBe(PAGINATION_LIMITS.MIN);
    expect(createPaginationParams({ limit: -5 }).limit).toBe(PAGINATION_LIMITS.MIN);
    // A limit already in range is left alone.
    expect(createPaginationParams({ limit: 37 }).limit).toBe(37);
  });

  it('preserves an explicit backward direction', () => {
    expect(createPaginationParams({ direction: 'backward' }).direction).toBe('backward');
  });
});

describe('the cursor codec', () => {
  it('round-trips every field of the position', () => {
    const position = {
      field: 'created_at',
      value: '2026-08-24T10:00:00.000Z',
      direction: 'forward',
    } as const;
    expect(decodeCursor(encodeCursor(position))).toEqual(position);
  });

  it('round-trips a numeric value without turning it into a string', () => {
    // Keyset pagination compares the decoded value against a column. A number
    // that comes back as "42" makes `WHERE id > $1` behave differently.
    const decoded = decodeCursor(encodeCursor({ field: 'id', value: 42, direction: 'backward' }));
    expect(decoded).toEqual({ field: 'id', value: 42, direction: 'backward' });
    expect(typeof decoded!.value).toBe('number');
  });

  it('emits URL-safe base64 so the cursor survives a query string', () => {
    // Cursors travel as `?cursor=...`. Standard base64 uses `+` and `/`, which
    // a query string mangles into a space and a path separator; base64url does
    // not. This asserts the alphabet, not just that it decodes locally.
    const cursor = encodeCursor({
      field: 'created_at',
      value: '2026-08-24T10:00:00.000Z??/+',
      direction: 'forward',
    });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeURIComponent(cursor)).toBe(cursor);
  });

  it('returns null for a cursor that is not one of ours', () => {
    // A truncated, hand-edited or stale-format cursor must degrade to "invalid
    // cursor", not to an exception escaping the request handler.
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor('not-a-cursor')).toBeNull();
    expect(decodeCursor('!!!!!!')).toBeNull();
    // Valid base64url, but the payload is not JSON.
    expect(decodeCursor(Buffer.from('hello there', 'utf-8').toString('base64url'))).toBeNull();
  });
});

describe('validatePaginationParams', () => {
  it('accepts params produced by createPaginationParams', () => {
    expect(validatePaginationParams(createPaginationParams({ limit: 20 }))).toBeNull();
    expect(
      validatePaginationParams(
        createPaginationParams({
          limit: 20,
          cursor: encodeCursor({ field: 'id', value: 1, direction: 'forward' }),
        })
      )
    ).toBeNull();
  });

  it('rejects out-of-range limits and an undecodable cursor', () => {
    // Raw query params reach this function unclamped, so these branches are
    // live. Each returns a message rather than throwing.
    expect(validatePaginationParams({ limit: 0 })).toMatch(/at least 1/i);
    expect(validatePaginationParams({ limit: 101 })).toMatch(/not exceed 100/i);
    expect(validatePaginationParams({ limit: 20, cursor: 'garbage' })).toMatch(/invalid cursor/i);
  });
});

describe('createPaginatedResponse', () => {
  it('returns { items, pagination } - never a bare array', () => {
    const response = createPaginatedResponse([{ id: 'a' }, { id: 'b' }], { hasMore: false });
    expect(Array.isArray(response)).toBe(false);
    expect(Object.keys(response).sort()).toEqual(['items', 'pagination']);
    expect(response.items).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('uses snake_case metadata keys, matching the wire format', () => {
    const response = createPaginatedResponse([], {
      hasMore: true,
      nextCursor: 'next',
      previousCursor: 'prev',
      totalCount: 7,
    });
    // The options argument is camelCase and the emitted envelope is snake_case
    // on purpose; that translation is the contract. A refactor that "makes
    // them consistent" leaves every client reading `undefined`.
    expect(response.pagination).toEqual({
      has_more: true,
      next_cursor: 'next',
      previous_cursor: 'prev',
      total_count: 7,
    });
  });

  it('omits optional metadata rather than inventing values', () => {
    const response = createPaginatedResponse([], { hasMore: false });
    expect(response.pagination.has_more).toBe(false);
    // A client testing `total_count !== undefined` to decide whether to render
    // "of N" must not be handed a fabricated 0.
    expect(response.pagination.next_cursor).toBeUndefined();
    expect(response.pagination.total_count).toBeUndefined();
  });

  it('copies the items array so a later mutation of the source cannot leak in', () => {
    const source = [{ id: 'a' }];
    const response = createPaginatedResponse(source, { hasMore: false });
    source.push({ id: 'b' });
    expect(response.items).toHaveLength(1);
    expect(Object.isFrozen(response.items)).toBe(true);
    expect(Object.isFrozen(response.pagination)).toBe(true);
  });

  it('survives a JSON round-trip unchanged', () => {
    const response = createPaginatedResponse([{ id: 'a' }], {
      hasMore: true,
      nextCursor: encodeCursor({ field: 'id', value: 'a', direction: 'forward' }),
    });
    expect(JSON.parse(JSON.stringify(response))).toEqual({
      items: [{ id: 'a' }],
      pagination: { has_more: true, next_cursor: response.pagination.next_cursor },
    });
  });
});
