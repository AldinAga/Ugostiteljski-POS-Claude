import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { canonicalize } from '../core/signed-json.js';

/**
 * Test-only issuer of employee assertions, standing in for cloud-api's
 * EmployeeAssertionService. Excluded from the production build (tsconfig.build.json).
 *
 * The signing prefix is written out literally here on purpose rather than imported from
 * core/employee-assertion.ts: if the verifier's constant drifted from the cloud's, a test that
 * borrowed it would drift with it and keep passing. cloud-api's spec pins the same literal.
 */
export const SIGNING_PREFIX_LITERAL = 'pos.employee_assertion.v1\n';

export interface TestKeyPair {
  publicKey: string; // base64 SPKI DER, the gateway's EMPLOYEE_ASSERTION_PUBLIC_KEY format
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}

export function makeKeyPair(): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey,
  };
}

export interface AssertionOverrides {
  typ?: string;
  v?: number;
  tenant_id?: string;
  employee_id?: string;
  permissions?: string[];
  issued_at?: string;
  expires_at?: string;
  /** Sign with a prefix other than the real one (cross-protocol signature reuse). */
  prefix?: string;
}

export function makeAssertion(keys: TestKeyPair, overrides: AssertionOverrides = {}): string {
  const now = Date.now();
  const payload = {
    typ: overrides.typ ?? 'pos.employee_assertion',
    v: overrides.v ?? 1,
    tenant_id: overrides.tenant_id ?? 'tenant-unset',
    employee_id: overrides.employee_id ?? 'emp-unset',
    permissions: overrides.permissions ?? [],
    issued_at: overrides.issued_at ?? new Date(now - 60_000).toISOString(),
    expires_at: overrides.expires_at ?? new Date(now + 60 * 60_000).toISOString(),
    nonce: randomUUID(),
    key_id: 'test-key',
  };
  const message = (overrides.prefix ?? SIGNING_PREFIX_LITERAL) + canonicalize(payload);
  const signature = sign(null, Buffer.from(message, 'utf8'), keys.privateKey).toString('base64');
  return Buffer.from(JSON.stringify({ payload, signature }), 'utf8').toString('base64url');
}

/**
 * Written out literally for the same reason as SIGNING_PREFIX_LITERAL: cloud-api's spec pins the
 * identical string, so the two sides agree through the specs and not through a shared constant.
 */
export const APPROVAL_SIGNING_PREFIX_LITERAL = 'pos.approval_assertion.v1\n';

export interface ApprovalOverrides {
  typ?: string;
  v?: number;
  tenant_id?: string;
  approver_id?: string;
  requester_id?: string;
  action?: string;
  document_id?: string;
  issued_at?: string;
  expires_at?: string;
  nonce?: string;
  /** Sign with a prefix other than the approval one (cross-protocol signature reuse). */
  prefix?: string;
}

/** Test-only issuer of the supervisor approval token (cloud-api: issueApproval). */
export function makeApproval(keys: TestKeyPair, overrides: ApprovalOverrides = {}): string {
  const now = Date.now();
  const payload = {
    typ: overrides.typ ?? 'pos.approval_assertion',
    v: overrides.v ?? 1,
    tenant_id: overrides.tenant_id ?? 'tenant-unset',
    approver_id: overrides.approver_id ?? 'approver-unset',
    requester_id: overrides.requester_id ?? 'requester-unset',
    action: overrides.action ?? 'fiscal.refund',
    document_id: overrides.document_id ?? 'doc-unset',
    issued_at: overrides.issued_at ?? new Date(now - 5_000).toISOString(),
    expires_at: overrides.expires_at ?? new Date(now + 120_000).toISOString(),
    nonce: overrides.nonce ?? randomUUID(),
    key_id: 'test-key',
  };
  const message = (overrides.prefix ?? APPROVAL_SIGNING_PREFIX_LITERAL) + canonicalize(payload);
  const signature = sign(null, Buffer.from(message, 'utf8'), keys.privateKey).toString('base64');
  return Buffer.from(JSON.stringify({ payload, signature }), 'utf8').toString('base64url');
}
