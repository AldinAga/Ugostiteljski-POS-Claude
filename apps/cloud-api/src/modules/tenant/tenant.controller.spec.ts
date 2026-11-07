import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { TenantController } from './tenant.controller';

describe('TenantController: GET me/branding', () => {
  it('returns only the caller tenant display fields, never the whole row', async () => {
    const tenantService: any = {
      findById: jest.fn(async (id: string) => ({
        id,
        name: 'Dunja',
        slug: 'dunja',
        settings: { secret: 'x' },
        branding: { logoUrl: 'http://cdn/logo.png', logoKey: 'k', primaryColor: '#123456' },
      })),
    };
    const controller = new TenantController(tenantService);
    await expect(controller.ownBranding({ tenantId: 'tenant-1' })).resolves.toEqual({
      name: 'Dunja',
      logoUrl: 'http://cdn/logo.png',
      primaryColor: '#123456',
    });
    expect(tenantService.findById).toHaveBeenCalledWith('tenant-1');
  });

  it('answers null for a restaurant without a logo', async () => {
    const tenantService: any = {
      findById: jest.fn(async () => ({ id: 't', name: 'Bez loga', branding: {} })),
    };
    const controller = new TenantController(tenantService);
    await expect(controller.ownBranding({ tenantId: 't' })).resolves.toEqual({
      name: 'Bez loga',
      logoUrl: null,
      primaryColor: null,
    });
  });

  it('refuses a caller with no tenant', async () => {
    const tenantService: any = { findById: jest.fn() };
    const controller = new TenantController(tenantService);
    await expect(controller.ownBranding({})).rejects.toBeInstanceOf(ForbiddenException);
    expect(tenantService.findById).not.toHaveBeenCalled();
  });

  it('is open to a kitchen screen by explicit opt-in', () => {
    expect(Reflect.getMetadata('allow-kds-terminal', TenantController.prototype.ownBranding)).toBe(
      true
    );
  });
});

// TenantController carries @SkipTenancy() (its :id is not a `tenantId` selector
// TenancyGuard would compare), so the controller itself must pin every :id to the
// caller's authenticated tenant. Before this, any tenant's owner could read,
// rename, suspend or re-brand another tenant by id, and list every tenant.
describe('TenantController — own tenant only', () => {
  const own = { tenantId: 'tenant-1' };
  let tenantService: any;
  let controller: TenantController;

  beforeEach(() => {
    tenantService = {
      findAll: jest.fn().mockResolvedValue([{ id: 'tenant-1' }, { id: 'tenant-2' }]),
      findById: jest.fn(async (id: string) => ({ id, slug: id === 'tenant-1' ? 'a' : 'b' })),
      findBySlug: jest.fn(async (slug: string) => ({ id: slug === 'a' ? 'tenant-1' : 'tenant-2' })),
      update: jest.fn(),
      delete: jest.fn(),
      uploadBrandingLogo: jest.fn(),
      uploadBrandingBackground: jest.fn(),
    };
    controller = new TenantController(tenantService);
  });

  const png = { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: 'l.png', size: 1 };

  it('exposes no POST /tenants: creating a tenant is not a tenant-token act', () => {
    // Read from the routing metadata, not from the method name, so a renamed
    // handler still counts. A tenant owner calling POST /tenants now gets 404.
    const posts = Object.getOwnPropertyNames(TenantController.prototype)
      .map((name) => (TenantController.prototype as any)[name])
      .filter(
        (fn) =>
          typeof fn === 'function' &&
          Reflect.getMetadata(METHOD_METADATA, fn) === RequestMethod.POST &&
          ['', '/'].includes(String(Reflect.getMetadata(PATH_METADATA, fn)))
      );
    expect(posts).toEqual([]);
    // Non-vacuity: the POST branding routes are still found by the same probe shape.
    const brandingPosts = Object.getOwnPropertyNames(TenantController.prototype).filter(
      (name) =>
        Reflect.getMetadata(METHOD_METADATA, (TenantController.prototype as any)[name]) ===
        RequestMethod.POST
    );
    expect(brandingPosts.sort()).toEqual(['uploadBackground', 'uploadLogo']);
  });

  it('lists only the caller tenant, never every tenant', async () => {
    await expect(controller.findAll(own)).resolves.toEqual([{ id: 'tenant-1', slug: 'a' }]);
    expect(tenantService.findAll).not.toHaveBeenCalled();
  });

  it.each([
    ['findById', (c: TenantController) => c.findById('tenant-2', own)],
    ['update', (c: TenantController) => c.update('tenant-2', { name: 'x' }, own)],
    ['delete', (c: TenantController) => c.delete('tenant-2', own)],
    ['uploadLogo', (c: TenantController) => c.uploadLogo('tenant-2', png, own)],
    ['uploadBackground', (c: TenantController) => c.uploadBackground('tenant-2', png, own)],
  ])('%s refuses another tenant id with 403 and never calls the service', async (_n, call) => {
    await expect(call(controller)).rejects.toBeInstanceOf(ForbiddenException);
    expect(tenantService.findById).not.toHaveBeenCalled();
    expect(tenantService.update).not.toHaveBeenCalled();
    expect(tenantService.delete).not.toHaveBeenCalled();
    expect(tenantService.uploadBrandingLogo).not.toHaveBeenCalled();
    expect(tenantService.uploadBrandingBackground).not.toHaveBeenCalled();
  });

  it('findById still serves the caller tenant', async () => {
    await expect(controller.findById('tenant-1', own)).resolves.toEqual({
      id: 'tenant-1',
      slug: 'a',
    });
  });

  it('findBySlug refuses a slug that resolves to another tenant', async () => {
    // 404, same as an unknown slug: no oracle for which slugs other tenants use.
    await expect(controller.findBySlug('b', own)).rejects.toBeInstanceOf(NotFoundException);
    tenantService.findBySlug.mockResolvedValueOnce(undefined);
    await expect(controller.findBySlug('nope', own)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.findBySlug('a', own)).resolves.toEqual({ id: 'tenant-1' });
  });
});

describe('TenantController — POST :id/branding/logo', () => {
  let tenantService: any;
  let controller: TenantController;

  beforeEach(() => {
    tenantService = { uploadBrandingLogo: jest.fn() };
    controller = new TenantController(tenantService);
  });

  const pngFile = {
    buffer: Buffer.from('fake-png-bytes'),
    mimetype: 'image/png',
    originalname: 'logo.png',
    size: 14,
  };

  it('rejects when no file is uploaded', async () => {
    await expect(
      controller.uploadLogo('tenant-1', undefined, { tenantId: 'tenant-1' })
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tenantService.uploadBrandingLogo).not.toHaveBeenCalled();
  });

  it('rejects an unsupported mime type (e.g. application/pdf) without calling the service', async () => {
    await expect(
      controller.uploadLogo(
        'tenant-1',
        { ...pngFile, mimetype: 'application/pdf' },
        { tenantId: 'tenant-1' }
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tenantService.uploadBrandingLogo).not.toHaveBeenCalled();
  });

  it('accepts a valid image and delegates to tenantService.uploadBrandingLogo with the id and file', async () => {
    const updatedTenant = { id: 'tenant-1', branding: { logoKey: 'k', logoUrl: 'u' } };
    tenantService.uploadBrandingLogo.mockResolvedValueOnce(updatedTenant);

    const result = await controller.uploadLogo('tenant-1', pngFile, { tenantId: 'tenant-1' });

    expect(tenantService.uploadBrandingLogo).toHaveBeenCalledWith('tenant-1', pngFile);
    expect(result).toBe(updatedTenant);
  });

  it.each(['image/jpeg', 'image/webp', 'image/svg+xml'])(
    'accepts %s as a valid logo mime type',
    async (mimetype) => {
      tenantService.uploadBrandingLogo.mockResolvedValueOnce({ id: 'tenant-1' });

      await controller.uploadLogo('tenant-1', { ...pngFile, mimetype }, { tenantId: 'tenant-1' });

      expect(tenantService.uploadBrandingLogo).toHaveBeenCalled();
    }
  );
});
