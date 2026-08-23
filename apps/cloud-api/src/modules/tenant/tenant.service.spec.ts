import { NotFoundException } from '@nestjs/common';
import { TenantService } from './tenant.service';

/**
 * Minimal drizzle-style chainable mock, same shape as
 * central-admin/test-helpers.ts `chain()` — kept local here since tenant
 * module has no shared test-helpers file yet.
 */
function chain(result: any): any {
  const obj: any = {
    from: () => obj,
    where: () => obj,
    orderBy: () => obj,
    limit: () => obj,
    values: () => obj,
    set: () => obj,
    returning: () => Promise.resolve(result),
    then: (resolve: (v: any) => any, reject?: (e: any) => any) =>
      Promise.resolve(result).then(resolve, reject),
  };
  return obj;
}

describe('TenantService.uploadBrandingLogo', () => {
  let db: any;
  let objectStorage: any;
  let service: TenantService;

  const tenantRow = {
    id: 'tenant-1',
    name: 'Konoba Mare',
    slug: 'konoba-mare',
    branding: { primaryColor: '#123456' },
    status: 'active',
  };

  const file = {
    buffer: Buffer.from('binary-logo-bytes'),
    mimetype: 'image/png',
    originalname: 'logo.png',
  };

  beforeEach(() => {
    db = { select: jest.fn(), update: jest.fn(), insert: jest.fn() };
    objectStorage = { uploadObject: jest.fn() };
    service = new TenantService(db, objectStorage);
  });

  it('throws NotFoundException when the tenant does not exist', async () => {
    db.select.mockReturnValueOnce(chain([]));

    await expect(service.uploadBrandingLogo('missing', file)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(objectStorage.uploadObject).not.toHaveBeenCalled();
  });

  it('uploads the file to object storage under a tenant-scoped key and merges logoKey/logoUrl into existing branding', async () => {
    db.select.mockReturnValueOnce(chain([tenantRow]));
    objectStorage.uploadObject.mockResolvedValueOnce({
      key: 'tenants/tenant-1/branding/logo-abc.png',
      bucket: 'test-bucket',
      url: 'https://s3.example.com/test-bucket/tenants/tenant-1/branding/logo-abc.png',
    });

    const setSpy = jest.fn(() =>
      chain([{ ...tenantRow, branding: { primaryColor: '#123456', logoKey: 'k', logoUrl: 'u' } }])
    );
    db.update.mockReturnValueOnce({ set: setSpy });

    const result = await service.uploadBrandingLogo('tenant-1', file);

    // Uploaded under a key scoped to this tenant, preserving the original extension.
    const [key, buffer, contentType] = objectStorage.uploadObject.mock.calls[0];
    expect(key).toMatch(/^tenants\/tenant-1\/branding\/logo-.+\.png$/);
    expect(buffer).toBe(file.buffer);
    expect(contentType).toBe('image/png');

    // branding update preserves existing keys and adds logoKey/logoUrl.
    expect(setSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        branding: expect.objectContaining({
          primaryColor: '#123456',
          logoKey: 'tenants/tenant-1/branding/logo-abc.png',
          logoUrl: 'https://s3.example.com/test-bucket/tenants/tenant-1/branding/logo-abc.png',
        }),
      })
    );
    expect(result).toBeDefined();
  });

  it('propagates a 503 (or any other error) from ObjectStorageService without touching the tenant row', async () => {
    db.select.mockReturnValueOnce(chain([tenantRow]));
    objectStorage.uploadObject.mockRejectedValueOnce(new Error('Object storage is not configured'));

    await expect(service.uploadBrandingLogo('tenant-1', file)).rejects.toThrow(
      'Object storage is not configured'
    );
    expect(db.update).not.toHaveBeenCalled();
  });
});
