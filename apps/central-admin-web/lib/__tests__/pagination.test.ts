import { describe, it, expect } from 'vitest';
import {
  buildListQuery,
  clampPage,
  clampPageSize,
  DEFAULT_PAGE_SIZE,
  LIST_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from '../pagination';

/**
 * These bounds mirror cloud-api's `CentralPaginationQueryDto`
 * (`@IsInt @Min(1)` on page, `@IsInt @Min(1) @Max(200)` on pageSize). Anything
 * this module lets through would be a 400 from the server, so the assertions
 * below are the client-side contract test for that DTO.
 */
describe('pagination clamping (mirrors CentralPaginationQueryDto)', () => {
  it('clamps page to a >= 1 integer', () => {
    expect(clampPage(undefined)).toBe(1);
    expect(clampPage(0)).toBe(1);
    expect(clampPage(-4)).toBe(1);
    expect(clampPage(Number.NaN)).toBe(1);
    expect(clampPage(2.7)).toBe(2);
    expect(clampPage(3)).toBe(3);
  });

  it('never lets pageSize exceed the server maximum of 200', () => {
    expect(MAX_PAGE_SIZE).toBe(200);
    expect(clampPageSize(201)).toBe(MAX_PAGE_SIZE);
    expect(clampPageSize(10_000)).toBe(MAX_PAGE_SIZE);
    expect(clampPageSize(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PAGE_SIZE);
    expect(LIST_PAGE_SIZE).toBeLessThanOrEqual(MAX_PAGE_SIZE);
  });

  it('clamps pageSize to a >= 1 integer and defaults to the service default', () => {
    expect(clampPageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
    expect(clampPageSize(Number.NaN)).toBe(DEFAULT_PAGE_SIZE);
    expect(clampPageSize(0)).toBe(1);
    expect(clampPageSize(-3)).toBe(1);
    expect(clampPageSize(25.9)).toBe(25);
  });
});

describe('buildListQuery', () => {
  it('always sends both clamped pagination params', () => {
    expect(buildListQuery({ page: 3, pageSize: 25 })).toBe('?page=3&pageSize=25');
    expect(buildListQuery()).toBe(`?page=1&pageSize=${DEFAULT_PAGE_SIZE}`);
  });

  it('clamps out-of-range values instead of putting a 400-triggering value on the wire', () => {
    expect(buildListQuery({ page: 0, pageSize: 5_000 })).toBe(`?page=1&pageSize=${MAX_PAGE_SIZE}`);
    expect(buildListQuery({ page: Number.NaN, pageSize: Number.NaN })).toBe(
      `?page=1&pageSize=${DEFAULT_PAGE_SIZE}`,
    );
  });

  it('appends extra filters and drops empty ones', () => {
    expect(buildListQuery({ page: 2, pageSize: 25 }, { q: 'kafi ć' })).toBe(
      '?page=2&pageSize=25&q=kafi+%C4%87',
    );
    expect(buildListQuery({ page: 1, pageSize: 25 }, { tenantId: undefined, q: '' })).toBe(
      '?page=1&pageSize=25',
    );
  });
});
