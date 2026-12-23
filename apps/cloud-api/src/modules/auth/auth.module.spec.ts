// The guard is a module-level `throw` (it has to
// be: JwtModule.register() takes a static config object, not a factory), so the only way
// to exercise it is jest.resetModules() + a dynamic import per case.
describe('AuthModule bootstrap (fail-closed JWT_SECRET check)', () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalAppEnv = process.env.APP_ENV;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
    if (originalAppEnv === undefined) {
      delete process.env.APP_ENV;
    } else {
      process.env.APP_ENV = originalAppEnv;
    }
    process.env.NODE_ENV = originalNodeEnv;
    jest.resetModules();
  });

  it('refuses to import with NODE_ENV=production alone (no APP_ENV) and no JWT_SECRET', async () => {
    delete process.env.JWT_SECRET;
    delete process.env.APP_ENV;
    process.env.NODE_ENV = 'production';
    jest.resetModules();

    await expect(import('./auth.module')).rejects.toThrow(/JWT_SECRET/);
  });

  it('refuses to import with APP_ENV=production and no JWT_SECRET set', async () => {
    delete process.env.JWT_SECRET;
    process.env.APP_ENV = 'production';
    jest.resetModules();

    await expect(import('./auth.module')).rejects.toThrow(/production/i);
  });

  it('imports fine outside production with no secret set (dev/CI convenience)', async () => {
    delete process.env.JWT_SECRET;
    process.env.APP_ENV = 'development';
    jest.resetModules();

    await expect(import('./auth.module')).resolves.toBeDefined();
  });

  it('imports fine in staging with no secret set', async () => {
    delete process.env.JWT_SECRET;
    process.env.APP_ENV = 'staging';
    jest.resetModules();

    await expect(import('./auth.module')).resolves.toBeDefined();
  });

  it('imports fine in production when a real secret IS set', async () => {
    process.env.JWT_SECRET = 'a-real-production-secret';
    process.env.APP_ENV = 'production';
    jest.resetModules();

    await expect(import('./auth.module')).resolves.toBeDefined();
  });

  it('names the variable in the error and does not leak the fallback secret value', async () => {
    delete process.env.JWT_SECRET;
    process.env.APP_ENV = 'production';
    jest.resetModules();

    const error = await import('./auth.module').then(
      () => null,
      (e: unknown) => e as Error
    );

    expect(error).toBeInstanceOf(Error);
    // Names the exact variable an operator has to set...
    expect(error!.message).toContain('JWT_SECRET');
    expect(error!.message).toContain('APP_ENV=production');
    // ...but never echoes the fallback itself, so the message is safe to log/ship
    // in a crash report or a container's stdout.
    expect(error!.message).not.toContain('dev-only-insecure-default-secret-change-in-production');
    expect(error!.message).not.toMatch(/dev-only-insecure/);
  });
});
