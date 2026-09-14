import { describe, it, expect } from 'vitest';
import { isValidUuidV7 } from '@pos/contracts';
import { uuidv7, FIXED_UUIDV7, uuidv7For, branded, uuidv4Batch } from './ids';

describe('uuidv7', () => {
  it('generates a structurally valid UUIDv7', () => {
    expect(isValidUuidV7(uuidv7())).toBe(true);
  });

  it('generates unique IDs across calls', () => {
    const ids = new Set(Array.from({ length: 20 }, () => uuidv7()));
    expect(ids.size).toBe(20);
  });

  it('embeds a roughly-current timestamp in the first 48 bits (time-ordered)', () => {
    const before = Date.now();
    const id = uuidv7();
    const after = Date.now();

    const hex = id.replace(/-/g, '').slice(0, 12);
    const embeddedMs = parseInt(hex, 16);
    expect(embeddedMs).toBeGreaterThanOrEqual(before - 1);
    expect(embeddedMs).toBeLessThanOrEqual(after + 1);
  });
});

describe('FIXED_UUIDV7', () => {
  it('is itself a valid UUIDv7 (the module throws at import time otherwise)', () => {
    expect(isValidUuidV7(FIXED_UUIDV7)).toBe(true);
  });
});

describe('uuidv7For', () => {
  it('is deterministic for the same index', () => {
    expect(uuidv7For(42)).toBe(uuidv7For(42));
  });

  it('produces different ids for different indices', () => {
    expect(uuidv7For(1)).not.toBe(uuidv7For(2));
  });

  it('always returns a structurally valid UUIDv7', () => {
    for (const i of [0, 1, 42, 999999]) {
      expect(isValidUuidV7(uuidv7For(i))).toBe(true);
    }
  });
});

describe('branded', () => {
  it('passes the string value through unchanged (compile-time cast only)', () => {
    const id = branded<'TenantId'>('abc-123');
    expect(id as unknown as string).toBe('abc-123');
  });
});

describe('uuidv4Batch', () => {
  it('returns exactly `count` unique UUIDs', () => {
    const batch = uuidv4Batch(10);
    expect(batch).toHaveLength(10);
    expect(new Set(batch).size).toBe(10);
  });

  it('returns an empty array for count 0', () => {
    expect(uuidv4Batch(0)).toEqual([]);
  });
});
