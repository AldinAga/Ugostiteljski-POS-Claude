import * as crypto from 'node:crypto';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { EmployeeAssertionService } from './employee-assertion.service';
import { Ed25519Service } from '../../common/crypto/ed25519.service';

/**
 * The supervisor approval token for a fiscal storno. The prefix is written out here, not
 * imported: the gateway's verifier pins the same literal in its own suite, so the two sides agree
 * through the specs and not through a constant that could drift on both ends at once.
 */
const APPROVAL_PREFIX = 'pos.approval_assertion.v1\n';
const EMPLOYEE_PREFIX = 'pos.employee_assertion.v1\n';
const TENANT = '11111111-1111-4111-8111-111111111111';
const APPROVER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const REQUESTER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const DOCUMENT = 'doc-0001';

function canonical(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  return (
    '{' + keys.map((k) => JSON.stringify(k) + ':' + JSON.stringify(payload[k])).join(',') + '}'
  );
}

function decode(token: string) {
  return JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
    payload: Record<string, any>;
    signature: string;
  };
}

describe('EmployeeAssertionService approval token', () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const privateKeyB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  let employees: { findActiveInActiveTenant: jest.Mock };
  let service: EmployeeAssertionService;

  const configWith = (key: string | undefined) => ({
    get: jest.fn((k: string) =>
      k === 'employeeAssertion.privateKey'
        ? key
        : k === 'employeeAssertion.keyId'
          ? 'key-1'
          : undefined
    ),
  });
  const build = (key: string | undefined = privateKeyB64) =>
    new EmployeeAssertionService(
      {} as any,
      employees as any,
      configWith(key) as any,
      new Ed25519Service()
    );
  const claim = {
    tenantId: TENANT,
    approverId: APPROVER,
    requesterId: REQUESTER,
    documentId: DOCUMENT,
  };

  beforeEach(() => {
    employees = { findActiveInActiveTenant: jest.fn().mockResolvedValue({ locationId: null }) };
    service = build();
  });

  it('binds the token to approver, requester and one document, for two minutes', async () => {
    const { approval, expiresAt } = await service.issueApproval(claim);
    const { payload } = decode(approval);
    expect(payload).toMatchObject({
      typ: 'pos.approval_assertion',
      v: 1,
      tenant_id: TENANT,
      approver_id: APPROVER,
      requester_id: REQUESTER,
      action: 'fiscal.refund',
      document_id: DOCUMENT,
      key_id: 'key-1',
    });
    expect(Date.parse(payload.expires_at) - Date.parse(payload.issued_at)).toBe(120_000);
    expect(expiresAt).toBe(payload.expires_at);
  });

  it('signs with the approval prefix, so it is not valid as an employee assertion', async () => {
    const { payload, signature } = decode((await service.issueApproval(claim)).approval);
    const publicKey = crypto.createPublicKey(privateKey);
    const verify = (prefix: string) =>
      crypto.verify(
        null,
        Buffer.from(prefix + canonical(payload), 'utf8'),
        publicKey,
        Buffer.from(signature, 'base64')
      );
    expect(verify(APPROVAL_PREFIX)).toBe(true);
    expect(verify(EMPLOYEE_PREFIX)).toBe(false);
  });

  it('refuses to issue for an approver who is inactive or in an inactive tenant', async () => {
    employees.findActiveInActiveTenant.mockResolvedValue(null);
    await expect(service.issueApproval(claim)).rejects.toBeInstanceOf(ForbiddenException);
    expect(employees.findActiveInActiveTenant).toHaveBeenCalledWith(TENANT, APPROVER);
  });

  it('is a 503, never an unsigned token, when no signing key is configured', async () => {
    await expect(build('').issueApproval(claim)).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });

  describe('verifyApproval (the token carried back in a fiscal event)', () => {
    it('accepts its own token for the same tenant, approver and requester', async () => {
      const { approval } = await service.issueApproval(claim);
      expect(service.verifyApproval(approval, claim)).toEqual({ ok: true });
    });

    it.each([
      ['tenantId', 'TENANT_MISMATCH', '22222222-2222-4222-8222-222222222222'],
      ['approverId', 'APPROVER_MISMATCH', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      ['requesterId', 'REQUESTER_MISMATCH', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
    ])('refuses a token whose %s differs', async (field, reason, other) => {
      const { approval } = await service.issueApproval(claim);
      expect(service.verifyApproval(approval, { ...claim, [field]: other })).toEqual({
        ok: false,
        reason,
      });
    });

    it('refuses a payload altered after signing', async () => {
      const { payload, signature } = decode((await service.issueApproval(claim)).approval);
      const forged = Buffer.from(
        JSON.stringify({ payload: { ...payload, approver_id: REQUESTER }, signature })
      ).toString('base64url');
      expect(service.verifyApproval(forged, { ...claim, approverId: REQUESTER })).toEqual({
        ok: false,
        reason: 'INVALID_SIGNATURE',
      });
    });

    it('refuses an employee assertion presented as an approval', async () => {
      const { payload } = decode((await service.issueApproval(claim)).approval);
      const signature = crypto
        .sign(null, Buffer.from(EMPLOYEE_PREFIX + canonical(payload), 'utf8'), privateKey)
        .toString('base64');
      const wrongDomain = Buffer.from(JSON.stringify({ payload, signature })).toString('base64url');
      expect(service.verifyApproval(wrongDomain, claim)).toEqual({
        ok: false,
        reason: 'INVALID_SIGNATURE',
      });
    });

    it('refuses garbage as malformed', () => {
      expect(service.verifyApproval('not-a-token', claim)).toEqual({
        ok: false,
        reason: 'MALFORMED',
      });
    });
  });
});
