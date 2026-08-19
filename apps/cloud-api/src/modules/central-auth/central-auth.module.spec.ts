describe('CentralAuthModule bootstrap (fail-closed CENTRAL_JWT_SECRET check)', () => {
  const originalSecret = process.env.CENTRAL_JWT_SECRET;
  const originalAppEnv = process.env.APP_ENV;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.CENTRAL_JWT_SECRET;
    } else {
      process.env.CENTRAL_JWT_SECRET = originalSecret;
    }
    if (originalAppEnv === undefined) {
      delete process.env.APP_ENV;
    } else {
      process.env.APP_ENV = originalAppEnv;
    }
    jest.resetModules();
  });

  it('refuses to import with APP_ENV=production and no CENTRAL_JWT_SECRET set', async () => {
    delete process.env.CENTRAL_JWT_SECRET;
    process.env.APP_ENV = 'production';
    jest.resetModules();

    await expect(import('./central-auth.module')).rejects.toThrow(/production/i);
  });

  it('imports fine outside production with no secret set (dev/CI convenience)', async () => {
    delete process.env.CENTRAL_JWT_SECRET;
    process.env.APP_ENV = 'development';
    jest.resetModules();

    await expect(import('./central-auth.module')).resolves.toBeDefined();
  });

  it('imports fine in production when a real secret IS set', async () => {
    process.env.CENTRAL_JWT_SECRET = 'a-real-production-secret';
    process.env.APP_ENV = 'production';
    jest.resetModules();

    await expect(import('./central-auth.module')).resolves.toBeDefined();
  });
});
