import { BadRequestException } from '@nestjs/common';
import { TenantController } from './tenant.controller';

describe('TenantController — POST :id/branding/logo', () => {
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
    await expect(controller.uploadLogo('tenant-1', undefined)).rejects.toBeInstanceOf(
      BadRequestException
    );
    expect(tenantService.uploadBrandingLogo).not.toHaveBeenCalled();
  });

  it('rejects an unsupported mime type (e.g. application/pdf) without calling the service', async () => {
    await expect(
      controller.uploadLogo('tenant-1', { ...pngFile, mimetype: 'application/pdf' })
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tenantService.uploadBrandingLogo).not.toHaveBeenCalled();
  });

  it('accepts a valid image and delegates to tenantService.uploadBrandingLogo with the id and file', async () => {
    const updatedTenant = { id: 'tenant-1', branding: { logoKey: 'k', logoUrl: 'u' } };
    tenantService.uploadBrandingLogo.mockResolvedValueOnce(updatedTenant);

    const result = await controller.uploadLogo('tenant-1', pngFile);

    expect(tenantService.uploadBrandingLogo).toHaveBeenCalledWith('tenant-1', pngFile);
    expect(result).toBe(updatedTenant);
  });

  it.each(['image/jpeg', 'image/webp', 'image/svg+xml'])(
    'accepts %s as a valid logo mime type',
    async (mimetype) => {
      tenantService.uploadBrandingLogo.mockResolvedValueOnce({ id: 'tenant-1' });

      await controller.uploadLogo('tenant-1', { ...pngFile, mimetype });

      expect(tenantService.uploadBrandingLogo).toHaveBeenCalled();
    }
  );
});
