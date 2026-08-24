import { describe, expect, it } from 'vitest';
import { ERROR_CODES, createError, createSuccess } from './errors';
import type { ApiEnvelope, ErrorCode, ErrorSeverity } from './errors';

/**
 * Contract tests for the API envelope.
 *
 * This is the single shape every HTTP response in the system is wrapped in,
 * and the four front-ends branch on it. The failure mode this suite is built
 * against is the one that already bit this repo: a response shape changed on
 * the server while a client was being written against the old one, and nothing
 * failed until integration. So the assertions here are deliberately about
 * SHAPE and about the exact key names - `data`, `error.code`, `success`,
 * `request_id`, `timestamp` - not about the types, which the compiler already
 * covers and which are erased before any of this runs.
 */

/**
 * The severity every code is expected to infer, and whether a client should
 * retry it. Written out longhand rather than derived from the implementation:
 * a table derived from the code under test asserts nothing.
 *
 * `retryable` is the load-bearing half. A client retry loop reads it directly,
 * so flipping a value here either produces a retry storm against an endpoint
 * that will never succeed, or drops a request that a single retry would have
 * completed.
 */
const EXPECTED: Record<ErrorCode, { severity: ErrorSeverity; retryable: boolean }> = {
  // Validation - the caller's fault, cheap, never retryable.
  VALIDATION_ERROR: { severity: 'low', retryable: false },
  INVALID_INPUT: { severity: 'low', retryable: false },
  MISSING_REQUIRED_FIELD: { severity: 'low', retryable: false },
  INVALID_FORMAT: { severity: 'low', retryable: false },
  VALUE_OUT_OF_RANGE: { severity: 'low', retryable: false },
  // Resource
  NOT_FOUND: { severity: 'low', retryable: false },
  ALREADY_EXISTS: { severity: 'low', retryable: false },
  CONFLICT: { severity: 'low', retryable: false },
  RESOURCE_DELETED: { severity: 'critical', retryable: false },
  // Auth
  UNAUTHORIZED: { severity: 'medium', retryable: false },
  FORBIDDEN: { severity: 'medium', retryable: false },
  INSUFFICIENT_PERMISSIONS: { severity: 'medium', retryable: false },
  TOKEN_EXPIRED: { severity: 'medium', retryable: false },
  TOKEN_INVALID: { severity: 'medium', retryable: false },
  // Business rules
  BUSINESS_RULE_VIOLATION: { severity: 'medium', retryable: false },
  INVALID_STATE_TRANSITION: { severity: 'medium', retryable: false },
  INSUFFICIENT_FUNDS: { severity: 'high', retryable: false },
  ORDER_ALREADY_PAID: { severity: 'high', retryable: false },
  ORDER_ALREADY_CANCELLED: { severity: 'high', retryable: false },
  TABLE_OCCUPIED: { severity: 'high', retryable: false },
  PRODUCT_UNAVAILABLE: { severity: 'high', retryable: false },
  SHIFT_ALREADY_CLOSED: { severity: 'high', retryable: false },
  // Rate limiting - retryable, that is the point of the code.
  RATE_LIMITED: { severity: 'medium', retryable: true },
  QUOTA_EXCEEDED: { severity: 'medium', retryable: false },
  // System
  INTERNAL_ERROR: { severity: 'high', retryable: false },
  SERVICE_UNAVAILABLE: { severity: 'high', retryable: true },
  DATABASE_ERROR: { severity: 'high', retryable: true },
  EXTERNAL_SERVICE_ERROR: { severity: 'high', retryable: true },
  TIMEOUT: { severity: 'critical', retryable: true },
  CONNECTION_ERROR: { severity: 'critical', retryable: true },
};

describe('ERROR_CODES', () => {
  it('is the exact published set of codes', () => {
    // Front-ends switch on these strings and log an "unknown error" fallback
    // for anything else. Adding a code is fine and requires updating this
    // list; renaming or removing one is a breaking change for every client
    // that already ships a branch for it.
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('contains no duplicates', () => {
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });
});

describe('createError', () => {
  it('assigns the documented severity and retryability to every code', () => {
    // Iterating the whole registry means a code that loses its `case` in the
    // severity switch (a rename, a reordering that drops it into another
    // branch) fails here rather than quietly falling through to the
    // `default: 'medium'` / not-retryable answer in production.
    for (const code of ERROR_CODES) {
      const envelope = createError(code, 'boom');
      expect(envelope.error).toMatchObject({
        code,
        severity: EXPECTED[code].severity,
        retryable: EXPECTED[code].retryable,
      });
    }
  });

  it('marks exactly the transient failures as retryable', () => {
    const retryable = ERROR_CODES.filter((code) => createError(code, 'x').error.retryable);
    // A client that retries anything outside this list is hammering an
    // endpoint that will keep saying no.
    expect([...retryable].sort()).toEqual([
      'CONNECTION_ERROR',
      'DATABASE_ERROR',
      'EXTERNAL_SERVICE_ERROR',
      'RATE_LIMITED',
      'SERVICE_UNAVAILABLE',
      'TIMEOUT',
    ]);
  });

  it('nests the code under `error`, not at the top level', () => {
    const envelope = createError('NOT_FOUND', 'Order not found');
    expect(Object.keys(envelope).sort()).toEqual(['error', 'request_id', 'success', 'timestamp']);
    expect(envelope.error.code).toBe('NOT_FOUND');
    expect(envelope.error.message).toBe('Order not found');
    // Flattening the envelope (`{ success, code, message }`) is the exact kind
    // of "small tidy-up" that breaks every client's error handler.
    expect((envelope as unknown as Record<string, unknown>).code).toBeUndefined();
  });

  it('lets callers override the inferred severity and retryability', () => {
    const envelope = createError('INTERNAL_ERROR', 'boom', {
      severity: 'low',
      retryable: true,
      documentation_url: 'https://example.invalid/errors/internal',
      request_id: 'req_fixed',
    });
    expect(envelope.error.severity).toBe('low');
    expect(envelope.error.retryable).toBe(true);
    expect(envelope.error.documentation_url).toBe('https://example.invalid/errors/internal');
    expect(envelope.request_id).toBe('req_fixed');
  });

  it('carries field-level details through for form validation', () => {
    // admin-web and pos-web map these onto individual inputs, so `field` and
    // `message` are part of the contract, not debug noise.
    const envelope = createError('VALIDATION_ERROR', 'Invalid order', {
      details: [{ field: 'items[0].quantity', message: 'must be positive', value: -1 }],
    });
    expect(envelope.error.details).toEqual([
      { field: 'items[0].quantity', message: 'must be positive', value: -1 },
    ]);
  });

  it('always emits a request id and an ISO-8601 UTC timestamp', () => {
    const envelope = createError('INTERNAL_ERROR', 'boom');
    expect(envelope.request_id).toMatch(/^req_/);
    expect(envelope.request_id.length).toBeGreaterThan(4);
    // Log correlation across cloud-api, cloud-worker and the gateway parses
    // this. A locale-formatted date here is unparseable on the other end.
    expect(envelope.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(new Date(envelope.timestamp).toISOString()).toBe(envelope.timestamp);
  });

  it('generates a distinct request id per envelope', () => {
    const ids = new Set(Array.from({ length: 50 }, () => createError('TIMEOUT', 'x').request_id));
    expect(ids.size).toBe(50);
  });
});

describe('createSuccess', () => {
  it('puts the payload under `data` and nothing else at the top level', () => {
    const envelope = createSuccess({ id: 'order-1' });
    expect(Object.keys(envelope).sort()).toEqual(['data', 'request_id', 'success', 'timestamp']);
    expect(envelope.data).toEqual({ id: 'order-1' });
  });

  it('wraps an array payload rather than returning it bare', () => {
    // The bare-array-versus-envelope confusion is precisely what broke a
    // notifications client in this repo. The envelope is never optional.
    const envelope = createSuccess([1, 2, 3]);
    expect(Array.isArray(envelope)).toBe(false);
    expect(envelope.data).toEqual([1, 2, 3]);
  });
});

describe('the `success` discriminant', () => {
  it('is a boolean literal, so `if (envelope.success)` narrows correctly', () => {
    // Truthiness alone is not enough: a client doing `envelope.success === true`
    // must agree with one doing `if (envelope.success)`. Emitting the strings
    // "true"/"false", or omitting the field on success, breaks one of them.
    expect(createSuccess(null).success).toBe(true);
    expect(createError('NOT_FOUND', 'x').success).toBe(false);
  });

  it('routes an envelope of unknown provenance to exactly one branch', () => {
    const envelopes: ApiEnvelope<{ id: string }>[] = [
      createSuccess({ id: 'order-1' }),
      createError('NOT_FOUND', 'nope'),
    ];
    const seen: string[] = [];
    for (const envelope of envelopes) {
      if (envelope.success) {
        seen.push(`ok:${envelope.data.id}`);
      } else {
        seen.push(`err:${envelope.error.code}`);
      }
    }
    expect(seen).toEqual(['ok:order-1', 'err:NOT_FOUND']);
  });

  it('survives a JSON round-trip, which is how consumers actually receive it', () => {
    // `success: false` must not be dropped by serialisation, and the frozen
    // envelope must be plain-JSON-serialisable end to end.
    const parsed = JSON.parse(JSON.stringify(createError('TABLE_OCCUPIED', 'busy')));
    expect(parsed.success).toBe(false);
    expect(parsed.error.code).toBe('TABLE_OCCUPIED');
    expect(parsed.error.severity).toBe('high');
    expect(parsed.error.retryable).toBe(false);
  });
});
