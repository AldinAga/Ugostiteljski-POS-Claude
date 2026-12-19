import { describe, expect, it } from 'vitest';
import * as contracts from './index';

/**
 * Public surface test for @pos/contracts.
 *
 * Everything a consumer can reach lives behind `import { x } from
 * '@pos/contracts'`. Six packages and four front-ends import from this barrel,
 * and none of them are compiled as part of `pnpm --filter @pos/contracts test`
 * - so a symbol dropped from index.ts while its definition stays in place
 * produces no error at all in this package. It fails in the consumers, later,
 * and the "it still exists in the file" reading makes it look like their
 * problem.
 *
 * Types are absent from this list because they are erased before this file
 * runs. This asserts the RUNTIME surface: the values, which are the ones that
 * become `undefined is not a function` in a consumer.
 */

const EXPECTED_RUNTIME_EXPORTS = [
  // id-types
  'asId',
  'isValidUuidV7',
  'extractTimestamp',
  // money
  'CURRENCIES',
  'money',
  'moneyFromMajor',
  'toMajor',
  'add',
  'subtract',
  'multiply',
  'divide',
  'equals',
  'isZero',
  'isPositive',
  'isNegative',
  'abs',
  'negate',
  'zero',
  'max',
  'min',
  // context
  'createTenantContext',
  'createLocationContext',
  'hasLocation',
  'requireLocation',
  // errors
  'ERROR_CODES',
  'createError',
  'createSuccess',
  // pagination
  'PAGINATION_LIMITS',
  'createPaginationParams',
  'createPaginatedResponse',
  'encodeCursor',
  'decodeCursor',
  'validatePaginationParams',
  // crash-report
  'CRASH_REPORT_APPS',
  'encodeCrashReportCursor',
  'decodeCrashReportCursor',
  // pairing codes (re-exported from @platform/onboarding/pairing under POS's names)
  'PAIRING_CODE_ALPHABET',
  'PAIRING_CODE_LENGTH',
  'PAIRING_CODE_TTL_MS',
  'generatePairingCode',
  'normalizeCode',
  'isWellFormedCode',
  'formatCode',
  // ip-guard (outbound-webhook range guard shared by cloud-api and cloud-worker)
  'isBlockedIPv4',
  'isBlockedIPv6',
  'parseIPv6',
  // demo-mail (what a demo tenant may send out, shared by cloud-api and cloud-worker)
  'parseDemoMailAllowlist',
  'demoMailRecipient',
  'demoBlockedReason',
].sort();

describe('the @pos/contracts public surface', () => {
  it('exports exactly the documented runtime symbols', () => {
    // Both directions matter. A missing name breaks a consumer; an unexpected
    // extra name is an internal helper that has escaped into the public API
    // and that someone will start depending on.
    expect(Object.keys(contracts).sort()).toEqual(EXPECTED_RUNTIME_EXPORTS);
  });

  it('exports no undefined bindings', () => {
    // A circular import between these modules resolves to `undefined` at
    // runtime while still typechecking cleanly.
    for (const name of EXPECTED_RUNTIME_EXPORTS) {
      expect(contracts[name as keyof typeof contracts], name).toBeDefined();
    }
  });

  it('keeps the private helpers private', () => {
    // `generateRequestId`, `inferSeverity` and `isRetryable` are deliberately
    // unexported: their behaviour is asserted through createError, and
    // exporting them would make the severity table a public contract.
    expect(Object.keys(contracts)).not.toContain('generateRequestId');
    expect(Object.keys(contracts)).not.toContain('inferSeverity');
    expect(Object.keys(contracts)).not.toContain('isRetryable');
  });

  it('is usable end to end through the barrel alone', () => {
    // A smoke test that goes through the package entry point exactly as a
    // consumer does, rather than through the individual modules the other
    // suites import.
    const ctx = contracts.createTenantContext({
      tenant_id: contracts.asId<'TenantId'>('018f3b7a-1234-7000-8000-000000000001'),
      correlation_id: 'corr_1',
    });
    const total = contracts.add(contracts.money(1000, 'RSD'), contracts.moneyFromMajor(5, 'RSD'));
    const envelope = contracts.createSuccess({
      tenant_id: ctx.tenant_id,
      total,
    });

    expect(envelope.success).toBe(true);
    expect(envelope.data.total).toEqual({ amount_minor: 1500, currency_code: 'RSD' });
  });
});
