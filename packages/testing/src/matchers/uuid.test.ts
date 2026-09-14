import { describe, it, expect } from 'vitest';
import { toBeUuid, toBeUuidV7 } from './uuid';
import { uuidv7 } from '../generators/ids';
import { randomUUID } from 'node:crypto';

describe('toBeUuid', () => {
  it('passes for a valid v4 UUID', () => {
    expect(toBeUuid(randomUUID()).pass).toBe(true);
  });

  it('passes for a valid v7 UUID', () => {
    expect(toBeUuid(uuidv7()).pass).toBe(true);
  });

  it('fails for a non-UUID string', () => {
    expect(toBeUuid('not-a-uuid').pass).toBe(false);
  });

  it('fails for a non-string value', () => {
    expect(toBeUuid(12345).pass).toBe(false);
    expect(toBeUuid(null).pass).toBe(false);
  });

  it('provides distinct pass/fail messages', () => {
    const failing = toBeUuid('nope');
    expect(failing.message()).toContain('to be a valid UUID');
  });
});

describe('toBeUuidV7', () => {
  it('passes only for v7 UUIDs, not v4', () => {
    expect(toBeUuidV7(uuidv7()).pass).toBe(true);
    expect(toBeUuidV7(randomUUID()).pass).toBe(false);
  });

  it('fails for garbage input', () => {
    expect(toBeUuidV7('garbage').pass).toBe(false);
  });
});
