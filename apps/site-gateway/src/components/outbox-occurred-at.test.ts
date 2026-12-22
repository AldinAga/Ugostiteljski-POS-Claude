import { describe, expect, it } from 'vitest';
import { occurredAtFor } from './outbox-occurred-at.js';

const trusted = new Date('2026-12-22T10:00:00.000Z');
const at = (offsetMs: number) => new Date(trusted.getTime() + offsetMs);

describe('occurredAtFor', () => {
  it('uses the local clock, as ISO UTC, when it is within 5 minutes ahead', () => {
    expect(occurredAtFor(at(5 * 60 * 1000), trusted)).toBe('2026-12-22T10:05:00.000Z');
    expect(occurredAtFor(at(1000), trusted)).toBe('2026-12-22T10:00:01.000Z');
  });

  it('switches to the trusted clock when the local clock is more than 5 minutes ahead', () => {
    expect(occurredAtFor(at(5 * 60 * 1000 + 1), trusted)).toBe(trusted.toISOString());
    expect(occurredAtFor(at(3 * 3600 * 1000), trusted)).toBe(trusted.toISOString());
  });

  it('keeps a local clock that is behind (the cloud only refuses the future)', () => {
    expect(occurredAtFor(at(-3600 * 1000), trusted)).toBe('2026-12-22T09:00:00.000Z');
  });
});
