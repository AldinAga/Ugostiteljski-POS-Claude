import { describe, expect, it, vi } from 'vitest';
import { EmployeeAssertionVerifier } from './employee-assertion.js';
import {
  APPROVAL_SIGNING_PREFIX_LITERAL,
  SIGNING_PREFIX_LITERAL,
  makeApproval,
  makeKeyPair,
} from '../test-support/employee-assertion.js';

const TENANT = 't-1';
const REQUESTER = 'cashier-1';
const APPROVER = 'sup-1';
const DOC = 'orig-doc-1';

function setup(now = () => new Date()) {
  const keys = makeKeyPair();
  const observed: Date[] = [];
  const verifier = new EmployeeAssertionVerifier({
    publicKey: keys.publicKey,
    now,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
    observeIssuedAt: (d) => observed.push(d),
  });
  const token = (o: Parameters<typeof makeApproval>[1] = {}) =>
    makeApproval(keys, {
      tenant_id: TENANT,
      approver_id: APPROVER,
      requester_id: REQUESTER,
      document_id: DOC,
      ...o,
    });
  const verify = (
    raw: string | undefined,
    over: Partial<{ documentId: string; employeeId: string }> = {}
  ) =>
    verifier.verifyApproval(raw, {
      tenantId: TENANT,
      documentId: DOC,
      employeeId: REQUESTER,
      ...over,
    });
  return { keys, verifier, token, verify, observed };
}

describe('EmployeeAssertionVerifier.verifyApproval', () => {
  it('pins the approval prefix by literal and keeps it apart from the employee one', () => {
    expect(APPROVAL_SIGNING_PREFIX_LITERAL).toBe('pos.approval_assertion.v1\n');
    expect(APPROVAL_SIGNING_PREFIX_LITERAL).not.toBe(SIGNING_PREFIX_LITERAL);
  });

  it('accepts a token for this tenant, document and cashier, and names the approver', () => {
    const { token, verify } = setup();
    const raw = token();
    expect(verify(raw)).toEqual({ ok: true, approverId: APPROVER, assertion: raw });
  });

  it('lets the approver be the requester (owner decision: a supervisor may approve their own storno)', () => {
    const { token, verify } = setup();
    expect(verify(token({ approver_id: REQUESTER }))).toMatchObject({
      ok: true,
      approverId: REQUESTER,
    });
  });

  it('is single use: the same token a second time is REPLAYED', () => {
    const { token, verify } = setup();
    const raw = token();
    expect(verify(raw).ok).toBe(true);
    expect(verify(raw)).toEqual({ ok: false, reason: 'REPLAYED' });
  });

  it('does not burn the nonce on a refused attempt', () => {
    const { token, verify } = setup();
    const raw = token();
    expect(verify(raw, { documentId: 'another' })).toEqual({
      ok: false,
      reason: 'DOCUMENT_MISMATCH',
    });
    expect(verify(raw).ok).toBe(true);
  });

  it.each([
    ['missing', undefined, 'MISSING'],
    ['garbage', 'not-a-token', 'MALFORMED'],
  ])('refuses a %s token', (_n, raw, reason) => {
    expect(setup().verify(raw as any)).toEqual({ ok: false, reason });
  });

  it('refuses everything when no public key is configured', () => {
    const verifier = new EmployeeAssertionVerifier({
      publicKey: undefined,
      now: () => new Date(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
      observeIssuedAt: () => {},
    });
    const { token } = setup();
    expect(
      verifier.verifyApproval(token(), { tenantId: TENANT, documentId: DOC, employeeId: REQUESTER })
    ).toEqual({ ok: false, reason: 'NO_PUBLIC_KEY' });
  });

  it('refuses an employee assertion signature presented as an approval (domain separation)', () => {
    const { token, verify } = setup();
    expect(verify(token({ prefix: SIGNING_PREFIX_LITERAL }))).toEqual({
      ok: false,
      reason: 'INVALID_SIGNATURE',
    });
  });

  it('refuses a token signed by another key', () => {
    const { verify } = setup();
    const other = makeKeyPair();
    const raw = makeApproval(other, {
      tenant_id: TENANT,
      approver_id: APPROVER,
      requester_id: REQUESTER,
      document_id: DOC,
    });
    expect(verify(raw)).toEqual({ ok: false, reason: 'INVALID_SIGNATURE' });
  });

  it.each([
    ['another type', { typ: 'pos.employee_assertion' }, 'WRONG_TYPE'],
    ['another version', { v: 2 }, 'WRONG_TYPE'],
    ['another action', { action: 'void.payment' }, 'WRONG_TYPE'],
    ['another tenant', { tenant_id: 'other' }, 'TENANT_MISMATCH'],
    ['another document', { document_id: 'other-doc' }, 'DOCUMENT_MISMATCH'],
    ['another cashier', { requester_id: 'cashier-2' }, 'REQUESTER_MISMATCH'],
  ])('refuses a token for %s', (_n, over, reason) => {
    const { token, verify } = setup();
    expect(verify(token(over as any))).toEqual({ ok: false, reason });
  });

  it('refuses an expired token and one issued in the future', () => {
    const { token, verify } = setup();
    expect(verify(token({ expires_at: new Date(Date.now() - 1000).toISOString() }))).toEqual({
      ok: false,
      reason: 'EXPIRED',
    });
    expect(verify(token({ issued_at: new Date(Date.now() + 10 * 60_000).toISOString() }))).toEqual({
      ok: false,
      reason: 'ISSUED_IN_FUTURE',
    });
  });

  it('raises the trusted-time floor with the cloud-signed issued_at of a verified token', () => {
    const { token, verify, observed } = setup();
    expect(verify(token()).ok).toBe(true);
    expect(observed).toHaveLength(1);
  });

  it('forgets a nonce once its token has expired, so the cache stays bounded', () => {
    let nowMs = Date.now();
    const { token, verify, verifier } = setup(() => new Date(nowMs));
    verify(token({ expires_at: new Date(nowMs + 1000).toISOString() }));
    expect(verifier.approvalNonceCount()).toBe(1);
    nowMs += 2000;
    verify(token());
    expect(verifier.approvalNonceCount()).toBe(1); // the old one pruned, the new one held
  });
});
