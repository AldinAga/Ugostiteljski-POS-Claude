import { resolveRequiredSecrets } from './resolve-secrets';

const getMany = jest.fn();

jest.mock('@pos/config', () => ({
  createSecretsProvider: jest.fn(() => ({ getMany })),
}));

const logger = { log: jest.fn(), error: jest.fn() };

describe('resolveRequiredSecrets', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    getMany.mockReset();
    logger.log.mockReset();
    logger.error.mockReset();
    // Reset to a clean slate so keys set by one test don't leak into another.
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    delete process.env.CSRF_SECRET;
    delete process.env.GUEST_QR_SECRET;
    delete process.env.EMPLOYEE_ASSERTION_PRIVATE_KEY;
    delete process.env.CENTRAL_ADMIN_SERVICE_TOKEN;
    delete process.env.APP_ENV;
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    delete process.env.SECRETS_PROVIDER;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('merges resolved secrets into process.env', async () => {
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://resolved',
      JWT_SECRET: 'resolved-jwt',
    });

    await resolveRequiredSecrets(logger as any);

    expect(process.env.DATABASE_URL).toBe('postgres://resolved');
    expect(process.env.JWT_SECRET).toBe('resolved-jwt');
  });

  it('asks the provider for the parent service token, so it can live in SSM, and merges it', async () => {
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://resolved',
      CENTRAL_ADMIN_SERVICE_TOKEN: 'svc-token-from-ssm',
    });

    await resolveRequiredSecrets(logger as any);

    expect(getMany).toHaveBeenCalledWith(expect.arrayContaining(['CENTRAL_ADMIN_SERVICE_TOKEN']));
    expect(process.env.CENTRAL_ADMIN_SERVICE_TOKEN).toBe('svc-token-from-ssm');
  });

  it('does not require the parent service token (unconfigured is a supported, honest state)', async () => {
    process.env.APP_ENV = 'production';
    process.env.JWT_SECRET = 'a';
    process.env.CSRF_SECRET = 'b';
    process.env.GUEST_QR_SECRET = 'c';
    process.env.EMPLOYEE_ASSERTION_PRIVATE_KEY = 'd';
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://prod' });

    await expect(resolveRequiredSecrets(logger as any)).resolves.toBeUndefined();
  });

  it('does not override an env var already set (operator override wins)', async () => {
    process.env.DATABASE_URL = 'postgres://already-set';
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://from-provider' });

    await resolveRequiredSecrets(logger as any);

    expect(process.env.DATABASE_URL).toBe('postgres://already-set');
  });

  it('throws and refuses to proceed when DATABASE_URL is missing (always required)', async () => {
    getMany.mockResolvedValue({});

    await expect(resolveRequiredSecrets(logger as any)).rejects.toThrow(/DATABASE_URL/);
    expect(logger.error).toHaveBeenCalled();
  });

  it('does not require JWT_SECRET/CSRF_SECRET in non-production when DATABASE_URL is present', async () => {
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://dev' });

    await expect(resolveRequiredSecrets(logger as any)).resolves.toBeUndefined();
  });

  it('requires JWT_SECRET/CSRF_SECRET/GUEST_QR_SECRET in production', async () => {
    process.env.APP_ENV = 'production';
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://prod' });

    await expect(resolveRequiredSecrets(logger as any)).rejects.toThrow(
      /JWT_SECRET.*CSRF_SECRET.*GUEST_QR_SECRET/
    );
  });

  it('requires the production secrets with NODE_ENV=production alone (no APP_ENV, as the image sets it)', async () => {
    process.env.NODE_ENV = 'production';
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://prod' });

    await expect(resolveRequiredSecrets(logger as any)).rejects.toThrow(
      /JWT_SECRET.*CSRF_SECRET.*GUEST_QR_SECRET/
    );
  });

  it('succeeds in production when all required secrets resolve', async () => {
    process.env.APP_ENV = 'production';
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://prod',
      JWT_SECRET: 'prod-jwt',
      CSRF_SECRET: 'prod-csrf',
      GUEST_QR_SECRET: 'prod-guest-qr',
      EMPLOYEE_ASSERTION_PRIVATE_KEY: 'prod-assertion-key',
    });

    await expect(resolveRequiredSecrets(logger as any)).resolves.toBeUndefined();
    expect(logger.log).toHaveBeenCalled();
  });

  // The licence signing key left with POS's own central admin; licences come from Centralni
  // admin, so a production deploy without it must start.
  it('no longer requires ENTITLEMENT_PRIVATE_KEY in production', async () => {
    process.env.APP_ENV = 'production';
    delete process.env.ENTITLEMENT_PRIVATE_KEY;
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://prod',
      JWT_SECRET: 'prod-jwt',
      CSRF_SECRET: 'prod-csrf',
      GUEST_QR_SECRET: 'prod-guest-qr',
      EMPLOYEE_ASSERTION_PRIVATE_KEY: 'prod-assertion-key',
    });

    await expect(resolveRequiredSecrets(logger as any)).resolves.toBeUndefined();
  });

  // Task 6: employee assertions have their own signing key. Without it every void on every
  // gateway would be refused at runtime, so production must refuse to start and say which one.
  it('refuses to start in production without EMPLOYEE_ASSERTION_PRIVATE_KEY, naming it', async () => {
    process.env.APP_ENV = 'production';
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://prod',
      JWT_SECRET: 'prod-jwt',
      CSRF_SECRET: 'prod-csrf',
      GUEST_QR_SECRET: 'prod-guest-qr',
    });

    await expect(resolveRequiredSecrets(logger as any)).rejects.toThrow(
      /EMPLOYEE_ASSERTION_PRIVATE_KEY/
    );
  });
});
