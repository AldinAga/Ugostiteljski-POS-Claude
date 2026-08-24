import { describe, expect, it } from 'vitest';
import { asId, extractTimestamp, isValidUuidV7 } from './id-types';
import type { OrderId } from './id-types';

/**
 * Contract tests for the ID layer.
 *
 * Every service in the system - cloud-api, site-gateway, cloud-worker and the
 * four front-ends - passes IDs across the wire as bare strings and relies on
 * `isValidUuidV7` to decide whether an inbound one is acceptable. The
 * interesting cases are therefore the REJECTIONS: a validator that has been
 * loosened (say, to a generic UUID regex during a debugging session) still
 * accepts every valid ID, so an accept-only test would not notice. It would
 * then let a UUIDv4 through, and `extractTimestamp` on a v4 returns 48 bits of
 * randomness read as a millisecond epoch - a timestamp somewhere in the year
 * 200,000, silently sorting the event stream wrong.
 */

// A real UUIDv7: version nibble 7, variant nibble 8/9/a/b.
const VALID_V7 = '018f3b7a-1234-7000-8000-123456789abc';

describe('isValidUuidV7', () => {
  it('accepts a well-formed UUIDv7 in either case', () => {
    expect(isValidUuidV7(VALID_V7)).toBe(true);
    expect(isValidUuidV7(VALID_V7.toUpperCase())).toBe(true);
  });

  it('accepts every legal variant nibble and no others', () => {
    for (const variant of ['8', '9', 'a', 'b']) {
      expect(isValidUuidV7(`018f3b7a-1234-7000-${variant}000-123456789abc`)).toBe(true);
    }
    // 0-7 and c-f are other UUID variants (NCS, Microsoft, reserved).
    for (const variant of ['0', '1', '7', 'c', 'd', 'e', 'f']) {
      expect(isValidUuidV7(`018f3b7a-1234-7000-${variant}000-123456789abc`)).toBe(false);
    }
  });

  it('rejects other UUID versions - v4 is the one that would actually show up', () => {
    // Same string, version nibble 4. Any Math.random()-based id generator or
    // `crypto.randomUUID()` produces these; they must not pass.
    expect(isValidUuidV7('018f3b7a-1234-4000-8000-123456789abc')).toBe(false);
    expect(isValidUuidV7('018f3b7a-1234-1000-8000-123456789abc')).toBe(false);
  });

  it('rejects malformed strings that a loose regex would let through', () => {
    expect(isValidUuidV7('')).toBe(false);
    expect(isValidUuidV7('not-a-uuid')).toBe(false);
    // Unhyphenated - some clients strip the dashes.
    expect(isValidUuidV7(VALID_V7.replace(/-/g, ''))).toBe(false);
    // Too short / too long in the final group.
    expect(isValidUuidV7('018f3b7a-1234-7000-8000-123456789ab')).toBe(false);
    expect(isValidUuidV7('018f3b7a-1234-7000-8000-123456789abcd')).toBe(false);
    // Non-hex character.
    expect(isValidUuidV7('018f3b7a-1234-7000-8000-123456789abg')).toBe(false);
    // Leading/trailing junk: the regex must stay anchored at both ends.
    expect(isValidUuidV7(` ${VALID_V7}`)).toBe(false);
    expect(isValidUuidV7(`${VALID_V7}\n`)).toBe(false);
    expect(isValidUuidV7(`urn:uuid:${VALID_V7}`)).toBe(false);
  });
});

describe('extractTimestamp', () => {
  it('reads the first 48 bits as a millisecond epoch', () => {
    // 0x018f3b7a1234 - the two hex groups either side of the first hyphen,
    // concatenated. Anything that changes which characters are sliced changes
    // this number.
    expect(extractTimestamp(VALID_V7)).toBe(0x018f3b7a1234);
  });

  it('round-trips a timestamp encoded into an id', () => {
    const now = Date.UTC(2026, 7, 24, 12, 0, 0);
    const hex = now.toString(16).padStart(12, '0');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
    expect(extractTimestamp(id)).toBe(now);
  });

  it('orders ids by time, which is the whole reason for UUIDv7', () => {
    const earlier = '018f3b7a-0000-7000-8000-ffffffffffff';
    const later = '018f3b7a-0001-7000-8000-000000000000';
    // Lexicographic order and timestamp order must agree - databases index on
    // the former and application code sorts on the latter.
    expect(earlier < later).toBe(true);
    expect(extractTimestamp(earlier)!).toBeLessThan(extractTimestamp(later)!);
  });

  it('returns null rather than a garbage number for a non-v7 id', () => {
    // A v4 id has 48 random bits where the timestamp belongs. Returning a
    // number here would put the event at a random point in the timeline.
    expect(extractTimestamp('018f3b7a-1234-4000-8000-123456789abc')).toBeNull();
    expect(extractTimestamp('not-a-uuid')).toBeNull();
    expect(extractTimestamp('')).toBeNull();
  });
});

describe('asId', () => {
  it('is an identity function at runtime - the brand is compile-time only', () => {
    // Consumers serialise branded ids straight into JSON bodies and SQL
    // parameters. If `asId` ever started wrapping the value in an object,
    // every one of those call sites would send `[object Object]`.
    const raw = VALID_V7;
    const id: OrderId = asId<'OrderId'>(raw);
    expect(id).toBe(raw);
    expect(typeof id).toBe('string');
    expect(JSON.stringify({ id })).toBe(`{"id":"${raw}"}`);
  });
});
