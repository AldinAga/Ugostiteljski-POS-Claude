import 'reflect-metadata';
import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApprovalController } from './approval.controller';
import { EmployeeController } from './employee.controller';
import { PinAttemptLimiter, PIN_FAILURE_LIMIT } from './pin-attempt-limiter';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';

const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const CASHIER = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const SUPERVISOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const APPROVE = 'pos.payments.refund.approve';

const terminal = (over: Record<string, unknown> = {}) => ({
  gatewayId: 'gw-1',
  terminalId: 'term-1',
  terminalType: 'pos' as const,
  tenantId: TENANT,
  locationId: LOCATION,
  kitchenStationId: null,
  terminalCreatedAt: new Date(0),
  ...over,
});
const request = (over: Record<string, unknown> = {}) =>
  ({
    gatewayTerminal: terminal(),
    tenantId: TENANT,
    employeeId: CASHIER,
    ip: '10.0.0.7',
    headers: { 'user-agent': 'jest' },
    ...over,
  }) as any;
const response = () => ({ setHeader: jest.fn(), cookie: jest.fn() }) as any;
const body = { pin: '4821', documentId: 'doc-1' };

describe('ApprovalController.issue', () => {
  let employees: { findByPin: jest.Mock };
  let rbac: { canAccess: jest.Mock };
  let assertions: { issueApproval: jest.Mock };
  let audit: { log: jest.Mock };
  let limiter: PinAttemptLimiter;
  let controller: ApprovalController;

  beforeEach(() => {
    employees = {
      findByPin: jest.fn().mockResolvedValue({
        id: SUPERVISOR,
        tenantId: TENANT,
        locationId: null,
        pinLookup: 'digest',
      }),
    };
    rbac = { canAccess: jest.fn().mockResolvedValue(true) };
    assertions = {
      issueApproval: jest
        .fn()
        .mockResolvedValue({ approval: 'signed-token', expiresAt: '2026-12-09T10:02:00.000Z' }),
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    limiter = new PinAttemptLimiter();
    controller = new ApprovalController(
      employees as any,
      rbac as any,
      assertions as any,
      audit as any,
      limiter
    );
  });

  it('issues a token bound to approver, requester and document, and sets no cookie', async () => {
    const res = response();
    const out = await controller.issue(body as any, request(), res);

    expect(out).toEqual({ approval: 'signed-token', expiresAt: '2026-12-09T10:02:00.000Z' });
    expect(assertions.issueApproval).toHaveBeenCalledWith({
      tenantId: TENANT,
      approverId: SUPERVISOR,
      requesterId: CASHIER,
      documentId: 'doc-1',
    });
    expect(rbac.canAccess).toHaveBeenCalledWith(TENANT, SUPERVISOR, APPROVE);
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('lets a supervisor approve their own storno (owner decision 2026-12-09)', async () => {
    employees.findByPin.mockResolvedValue({
      id: CASHIER,
      tenantId: TENANT,
      locationId: null,
      pinLookup: 'd',
    });
    await expect(controller.issue(body as any, request(), response())).resolves.toMatchObject({
      approval: 'signed-token',
    });
    expect(assertions.issueApproval).toHaveBeenCalledWith(
      expect.objectContaining({ approverId: CASHIER, requesterId: CASHIER })
    );
  });

  it('refuses a PIN that belongs to nobody, and counts it as a failure', async () => {
    employees.findByPin.mockResolvedValue(null);
    await expect(controller.issue(body as any, request(), response())).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(assertions.issueApproval).not.toHaveBeenCalled();
    // The permission query still ran, so a PIN that exists costs the same as one that does not.
    expect(rbac.canAccess).toHaveBeenCalledTimes(1);
  });

  it('refuses a PIN of someone without the approve permission, audits it, and counts a failure', async () => {
    rbac.canAccess.mockResolvedValue(false);
    await expect(controller.issue(body as any, request(), response())).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(assertions.issueApproval).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'fiscal.refund.approval.refused',
        metadata: expect.objectContaining({ reason: 'not_authorized' }),
      })
    );
    // Same answer as a wrong PIN: no oracle for which PINs exist.
    employees.findByPin.mockResolvedValue(null);
    const wrong = await controller.issue(body as any, request(), response()).catch((e) => e);
    const notAllowed = await controller.issue(body as any, request(), response()).catch((e) => e);
    expect(wrong.getResponse()).toEqual(notAllowed.getResponse());
  });

  it('a matching PIN without the permission still spends the lock budget (guessing supervisors locks the terminal)', async () => {
    rbac.canAccess.mockResolvedValue(false);
    for (let i = 0; i < PIN_FAILURE_LIMIT; i++) {
      await controller.issue(body as any, request(), response()).catch(() => undefined);
    }
    const err = await controller.issue(body as any, request(), response()).catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_LOCKED' });
  });

  it('refuses an employee bound to another location', async () => {
    employees.findByPin.mockResolvedValue({
      id: SUPERVISOR,
      tenantId: TENANT,
      locationId: '33333333-3333-4333-8333-333333333333',
      pinLookup: 'digest',
    });
    await expect(controller.issue(body as any, request(), response())).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(assertions.issueApproval).not.toHaveBeenCalled();
  });

  it('answers 429 without any lookup once the terminal is locked', async () => {
    employees.findByPin.mockResolvedValue(null);
    for (let i = 0; i < PIN_FAILURE_LIMIT; i++) {
      await controller.issue(body as any, request(), response()).catch(() => undefined);
    }
    employees.findByPin.mockClear();
    rbac.canAccess.mockClear();
    const res = response();
    const err = await controller.issue(body as any, request(), res).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_LOCKED' });
    expect(employees.findByPin).not.toHaveBeenCalled();
    expect(rbac.canAccess).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });

  it('spends the SAME lock as PIN login: approval guesses lock verify-pin on that terminal', async () => {
    employees.findByPin.mockResolvedValue(null);
    for (let i = 0; i < PIN_FAILURE_LIMIT; i++) {
      await controller.issue(body as any, request(), response()).catch(() => undefined);
    }
    const login = new EmployeeController(
      employees as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      audit as any,
      rbac as any,
      limiter,
      {} as any
    );
    const err = await login
      .verifyPin({ pin: '1111' } as any, request() as any, response())
      .catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
  });

  it('is only for a paired POS till', async () => {
    await expect(
      controller.issue(body as any, request({ gatewayTerminal: undefined }), response())
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      controller.issue(
        body as any,
        request({ gatewayTerminal: terminal({ terminalType: 'kds' }) }),
        response()
      )
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(employees.findByPin).not.toHaveBeenCalled();
  });

  it('audits an issued approval without the PIN', async () => {
    await controller.issue(body as any, request(), response());
    const row = audit.log.mock.calls.find(
      (c) => c[0].action === 'fiscal.refund.approval.issued'
    )![0];
    expect(row).toMatchObject({
      tenantId: TENANT,
      actorType: 'employee',
      actorId: SUPERVISOR,
      resourceType: 'fiscal_document',
      resourceId: 'doc-1',
      metadata: expect.objectContaining({ requesterId: CASHIER, terminalId: 'term-1' }),
    });
    expect(JSON.stringify(row)).not.toContain('4821');
  });

  it('carries the cashier-permission guard, the PIN throttle, and is not public', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, ApprovalController.prototype.issue)).toBe(
      'pos.payments.refund'
    );
    expect(Reflect.getMetadata(SKIP_AUTH_KEY, ApprovalController.prototype.issue)).toBeFalsy();
    class Reference {
      @Throttle({ default: { limit: 5, ttl: 60_000 } })
      handler() {}
    }
    const keys = Reflect.getMetadataKeys(Reference.prototype.handler);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(Reflect.getMetadata(key, ApprovalController.prototype.issue)).toEqual(
        Reflect.getMetadata(key, Reference.prototype.handler)
      );
    }
  });
});
