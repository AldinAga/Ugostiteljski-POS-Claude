/**
 * GET /auth/me through BOTH guards, with the real AuthController metadata (@RequireModule('identity')
 * on the class, @SkipLicence on the handler). A locked owner who reloads must still get a session
 * in every licence state, so neither LicenceGuard nor ModuleGuard may refuse it.
 */
import { Reflector } from '@nestjs/core';
import { AuthController } from '../../modules/auth/auth.controller';
import { LicenceGuard } from '../../modules/licence/licence.guard';
import { ModuleGuard } from './module.guard';

const licences: Array<[string, any]> = [
  ['VALID without the module', { state: 'VALID', modules: new Set(), limits: {} }],
  ['NONE (no row)', { state: 'NONE', modules: new Set(), limits: {} }],
  ['NONE (parent none)', { state: 'NONE', parentNone: true, modules: new Set(), limits: {} }],
  [
    'expired',
    { state: 'EXPIRED', reason: 'expired', lapsedReadable: true, modules: new Set(), limits: {} },
  ],
  [
    'suspended',
    {
      state: 'EXPIRED',
      reason: 'suspended',
      lapsedReadable: false,
      modules: new Set(),
      limits: {},
    },
  ],
  [
    'cancelled',
    {
      state: 'EXPIRED',
      reason: 'cancelled',
      lapsedReadable: false,
      modules: new Set(),
      limits: {},
    },
  ],
];

describe('GET /auth/me answers in every licence state (LicenceGuard + ModuleGuard)', () => {
  it.each(licences)('%s', async (_name, licence) => {
    const request: any = { tenantId: 't1', headers: {} };
    const context = {
      getHandler: () => AuthController.prototype.me,
      getClass: () => AuthController,
      switchToHttp: () => ({ getRequest: () => request }),
    } as any;
    const licenceGuard = new LicenceGuard(new Reflector(), {
      getForTenant: jest.fn().mockResolvedValue(licence),
    } as any);
    const moduleGuard = new ModuleGuard(new Reflector(), {} as any);
    (moduleGuard as any).checkOverrides = jest.fn(async () => undefined);

    await expect(licenceGuard.canActivate(context)).resolves.toBe(true);
    await expect(moduleGuard.canActivate(context)).resolves.toBe(true);
  });
});
