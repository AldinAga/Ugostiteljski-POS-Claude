import { ForbiddenException } from '@nestjs/common';
import { REJECT_API_KEY_KEY } from './jwt-auth.decorator';
import { ApprovalController } from '../../modules/auth/approval.controller';
import { AuthController } from '../../modules/auth/auth.controller';
import { EmployeeController, publicEmployee } from '../../modules/auth/employee.controller';
import { McpKeyController } from '../../modules/auth/mcp-key.controller';
import { RoleController } from '../../modules/auth/role.controller';
import { DeliverySettingsController } from '../../modules/delivery/delivery-settings.controller';
import { DeviceController } from '../../modules/devices/device.controller';
import { KdsController } from '../../modules/kds/kds.controller';
import { NotificationsController } from '../../modules/notifications/notifications.controller';
import { OnboardingController } from '../../modules/onboarding/onboarding.controller';
import { TableController } from '../../modules/tenant/table.controller';
import { CatalogController } from '../../modules/catalog/catalog.controller';
import {
  KEY_PROTECTED_MODULE_KEYS,
  TenantModuleController,
} from '../../modules/tenant/tenant-module.controller';
import { buildPosManifest, getModuleDependencies } from '@pos/module-registry';

/**
 * An automation key (mk_) must never create access that outlives the key, mint a login, or read
 * a secret. Each route below is one such path; deleting its @RejectApiKey() must fail this file.
 */
const REFUSED: Array<[string, any, string[]]> = [
  ['employees', EmployeeController, ['create', 'setPin', 'assignRole', 'revokeRole']],
  ['roles', RoleController, ['create', 'update', 'assignPermission', 'revokePermission']],
  ['auth', AuthController, ['issueWsTicket', 'issueGatewayAssertion']],
  ['approval', ApprovalController, ['issue']],
  ['delivery settings', DeliverySettingsController, ['upsert']],
  [
    'notifications',
    NotificationsController,
    ['createWebhookEndpoint', 'updateWebhookEndpoint', 'registerPushToken'],
  ],
  ['tables', TableController, ['getQrToken']],
  ['onboarding', OnboardingController, ['setOwnerPin']],
  ['mcp keys (whole controller)', McpKeyController, []],
];

describe('routes an automation key must be refused on', () => {
  it.each(REFUSED.filter(([, , m]) => m.length))('%s', (_name, ctrl, methods) => {
    for (const m of methods) {
      expect(typeof ctrl.prototype[m]).toBe('function');
      expect([m, Reflect.getMetadata(REJECT_API_KEY_KEY, ctrl.prototype[m])]).toEqual([m, true]);
    }
  });

  it('key management is refused as a whole controller', () => {
    expect(Reflect.getMetadata(REJECT_API_KEY_KEY, McpKeyController)).toBe(true);
  });

  it('device enrolment and approval are refused', () => {
    for (const m of ['claimGateway', 'generatePairingCode', 'approveTerminalRequest']) {
      const found = typeof (DeviceController.prototype as any)[m] === 'function';
      expect([
        m,
        found && Reflect.getMetadata(REJECT_API_KEY_KEY, (DeviceController.prototype as any)[m]),
      ]).toEqual([m, true]);
    }
  });
});

describe('employee responses', () => {
  it('never carry credential hashes', () => {
    const row = { id: 'e1', firstName: 'A', pinHash: 'h1', pinLookup: 'l1', passwordHash: 'h2' };
    expect(publicEmployee(row)).toEqual({ id: 'e1', firstName: 'A' });
  });

  it('list, get, create and update return no hashes', async () => {
    const row = { id: 'e1', pinHash: 'h1', pinLookup: 'l1', passwordHash: 'h2', isActive: true };
    const svc = {
      create: jest.fn(async () => row),
      findByTenant: jest.fn(async () => [row]),
      findById: jest.fn(async () => row),
      update: jest.fn(async () => row),
    };
    const c = new (EmployeeController as any)(svc, ...Array(8).fill({}));
    const req = { tenantId: 't1', employeeId: 'o1' };
    const outs = [
      await c.create({} as any, req),
      ...(await c.findAll(req)),
      await c.findById('e1', req),
      await c.update('e1', {} as any, req),
    ];
    for (const o of outs) expect(Object.keys(o)).toEqual(['id', 'isActive']);
  });

  it('a key may deactivate an employee but not reactivate one, and never touches an owner', async () => {
    const svc = { update: jest.fn(async () => ({ id: 'e1' })) };
    const owners = new Set(['owner-1']);
    const rbac = { isOwner: jest.fn(async (_t: string, id: string) => owners.has(id)) };
    const others = Array(8).fill({});
    others[5] = rbac; // constructor slot of RbacService
    const c = new (EmployeeController as any)(svc, ...others);
    const req = { tenantId: 't1', employeeId: 'o1', authMethod: 'mcp' };
    await expect(c.update('e1', { isActive: true } as any, req)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(svc.update).not.toHaveBeenCalled();
    await expect(c.update('owner-1', { email: 'x@evil.rs' } as any, req)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    await expect(c.update('owner-1', { isActive: false } as any, req)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(svc.update).not.toHaveBeenCalled();
    // The same edits on a non-owner, and on an owner by a signed-in person, go through.
    // E-mail is the login name: a key sets it on nobody, owner or not (shadowing via lower(email)).
    await expect(c.update('e1', { email: 'Owner@X.rs' } as any, req)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(svc.update).not.toHaveBeenCalled();
    await expect(
      c.update('owner-1', { email: 'new@x.rs' } as any, { tenantId: 't1', authMethod: 'bearer' })
    ).resolves.toBeDefined();
    await expect(c.update('e1', { isActive: false } as any, req)).resolves.toBeDefined();
    // A signed-in person may still reactivate.
    await expect(
      c.update('e1', { isActive: true } as any, { tenantId: 't1', authMethod: 'bearer' })
    ).resolves.toBeDefined();
  });
});

describe('DELETE /employees/:id', () => {
  const build = () => {
    const svc = { delete: jest.fn(async () => undefined) };
    const rbac = { isOwner: jest.fn(async (_t: string, id: string) => id === 'owner-1') };
    const others = Array(8).fill({});
    others[5] = rbac; // constructor slot of RbacService
    return { svc, c: new (EmployeeController as any)(svc, ...others) };
  };

  it('a key cannot deactivate an owner, and the service is never reached', async () => {
    const { svc, c } = build();
    const req = { tenantId: 't1', employeeId: 'o1', authMethod: 'mcp' };
    await expect(c.delete('owner-1', req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.delete).not.toHaveBeenCalled();
  });

  it('a key may still deactivate a non-owner, and a person may deactivate anyone', async () => {
    const { svc, c } = build();
    await c.delete('e1', { tenantId: 't1', authMethod: 'mcp' });
    await c.delete('owner-1', { tenantId: 't1', authMethod: 'bearer' });
    expect(svc.delete).toHaveBeenCalledTimes(2);
  });
});

describe('modules a key may not switch off', () => {
  const build = () => {
    const svc = { setLocalDisable: jest.fn(async () => ({ ok: true })) };
    return { svc, c: new TenantModuleController(svc as any) };
  };
  const body = { enabled: false } as any;

  it.each(['identity', 'tenancy', 'modules', 'subscription', 'fiscalization', 'audit'])(
    'refuses %s for a key and never reaches the service',
    async (key) => {
      const { svc, c } = build();
      await expect(
        c.setLocalDisable(key, body, { tenantId: 't', employeeId: 'e', authMethod: 'mcp' })
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(svc.setLocalDisable).not.toHaveBeenCalled();
    }
  );

  it('lets a key switch off an ordinary module, and a person switch off any', async () => {
    const { svc, c } = build();
    await c.setLocalDisable('inventory', body, {
      tenantId: 't',
      employeeId: 'e',
      authMethod: 'mcp',
    });
    await c.setLocalDisable('audit', body, {
      tenantId: 't',
      employeeId: 'e',
      authMethod: 'bearer',
    });
    expect(svc.setLocalDisable).toHaveBeenCalledTimes(2);
  });

  it('the protected list covers every module the registry marks core', () => {
    const core = buildPosManifest('0.0.0')
      .modules.filter((m) => m.core)
      .map((m) => m.key);
    for (const k of core) expect(KEY_PROTECTED_MODULE_KEYS.has(k)).toBe(true);
  });
});

describe('a key cannot switch off the money chain', () => {
  it('payments, cash, receipts, orders, catalog and everything they depend on are protected', () => {
    const seen = new Set<string>();
    const walk = (k: string) => {
      if (seen.has(k)) return;
      seen.add(k);
      getModuleDependencies(k).forEach(walk);
    };
    ['payments', 'cash', 'receipts', 'orders', 'catalog'].forEach(walk);
    for (const k of seen) expect(KEY_PROTECTED_MODULE_KEYS.has(k)).toBe(true);
  });

  it('the route answers 403 for each of them and never reaches the service', async () => {
    const svc = { setLocalDisable: jest.fn() };
    const c = new TenantModuleController(svc as any);
    for (const k of ['payments', 'cash', 'receipts', 'orders', 'catalog']) {
      await expect(
        c.setLocalDisable(k, { enabled: false } as any, {
          tenantId: 't',
          employeeId: 'e',
          authMethod: 'mcp',
        })
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(svc.setLocalDisable).not.toHaveBeenCalled();
  });
});

describe('tax profiles stay out of reach of a key', () => {
  it('POST /catalog/tax-profiles carries @RejectApiKey (removing it fails this test)', () => {
    const handler = CatalogController.prototype.createTaxProfile;
    expect(Reflect.getMetadata(REJECT_API_KEY_KEY, handler)).toBe(true);
  });
});

describe('push tokens', () => {
  it('an automation key never sees the token itself', async () => {
    const rows = [{ id: 'p1', platform: 'web', token: 'SECRET-PUSH-TOKEN' }];
    const svc = { listPushTokens: jest.fn(async () => rows) };
    const c = new NotificationsController(svc as any);
    const viaKey = await c.listPushTokens({ tenantId: 't', employeeId: 'e', authMethod: 'mcp' });
    expect(JSON.stringify(viaKey)).not.toContain('SECRET-PUSH-TOKEN');
    expect(viaKey).toEqual([{ id: 'p1', platform: 'web' }]);
    const viaPerson = await c.listPushTokens({
      tenantId: 't',
      employeeId: 'e',
      authMethod: 'bearer',
    });
    expect(viaPerson).toEqual(rows);
  });
});

describe('KDS board', () => {
  it('is read-only for an automation key, so a read raises no alert', () => {
    const kds = { getBoard: jest.fn((_p: any) => ({})) };
    const c = new KdsController(kds as any);
    const call = (req: any) => {
      (c as any).getBoard({ stationId: 's' }, req);
      return kds.getBoard.mock.calls.at(-1)![0].readOnly;
    };
    const base = { tenantId: 't1', locationId: 'l1', licence: { state: 'VALID' } };
    expect(call({ ...base, authMethod: 'mcp' })).toBe(true);
    expect(call({ ...base, authMethod: 'bearer' })).toBe(false);
  });
});
