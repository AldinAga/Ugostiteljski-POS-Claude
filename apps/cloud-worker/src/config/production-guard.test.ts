import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoDemoMailInProduction } from './production-guard.js';

/** A production environment with nothing wrong in it: real DB host, strong password, Redis with a password. */
const CLEAN = {
  DATABASE_URL: 'postgresql://pos_app:S7rong-Passw0rd-Value@postgres:5432/ugostiteljski_pos',
  REDIS_URL: 'redis://:An0ther-Strong-Value@redis:6379/0',
};

describe('assertNoDemoMailInProduction', () => {
  it.each([
    ['NODE_ENV', { NODE_ENV: 'production' }],
    ['APP_ENV', { APP_ENV: 'production' }],
  ])('refuses DEMO_MAIL_ALLOWLIST when %s is production', (_name, env) => {
    expect(() =>
      assertNoDemoMailInProduction({
        ...CLEAN,
        ...env,
        DEMO_MAIL_ALLOWLIST: 'owner@example.test',
      })
    ).toThrow(/Refusing to start: DEMO_MAIL_ALLOWLIST/);
  });

  it('refuses a value that is not a valid address too, since it still marks a demo file', () => {
    expect(() =>
      assertNoDemoMailInProduction({
        ...CLEAN,
        NODE_ENV: 'production',
        DEMO_MAIL_ALLOWLIST: 'not-an-address',
      })
    ).toThrow(/DEMO_MAIL_ALLOWLIST/);
  });

  it('does not print the configured address', () => {
    let message = '';
    try {
      assertNoDemoMailInProduction({
        ...CLEAN,
        NODE_ENV: 'production',
        DEMO_MAIL_ALLOWLIST: 'private.owner@example.test',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('private.owner');
  });

  it.each(['development', 'staging', 'test'])(
    'lets the allowlist and local settings through when both NODE_ENV and APP_ENV are %s (the NAS stack)',
    (value) => {
      expect(() =>
        assertNoDemoMailInProduction({
          NODE_ENV: value,
          APP_ENV: value,
          DEMO_MAIL_ALLOWLIST: 'owner@example.test',
          DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/pos_test',
        })
      ).not.toThrow();
    }
  );

  it.each([[{}], [{ DEMO_MAIL_ALLOWLIST: '' }], [{ DEMO_MAIL_ALLOWLIST: '  ' }]])(
    'lets a clean production environment through: %j',
    (extra) => {
      expect(() =>
        assertNoDemoMailInProduction({
          ...CLEAN,
          NODE_ENV: 'production',
          APP_ENV: 'production',
          ...extra,
        })
      ).not.toThrow();
    }
  );
});

describe('production worker refuses dev and test settings (names only, never values)', () => {
  const run = (over: Record<string, string | undefined>) => {
    const env = { ...CLEAN, NODE_ENV: 'production', ...over } as Record<string, string | undefined>;
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    assertNoDemoMailInProduction(env);
  };

  it.each([
    [
      'a local database host',
      { DATABASE_URL: 'postgresql://pos_app:S7rong-Passw0rd-Value@localhost:5432/pos' },
      'DATABASE_URL (local host)',
    ],
    [
      'a test database',
      { DATABASE_URL: 'postgresql://pos_app:S7rong-Passw0rd-Value@db:5432/pos_test' },
      'DATABASE_URL (test database)',
    ],
    [
      'the default postgres password',
      { DATABASE_URL: 'postgresql://postgres:postgres@db:5432/pos' },
      'DATABASE_URL (weak or empty password)',
    ],
    [
      'a short password',
      { DATABASE_URL: 'postgresql://pos_app:abc123@db:5432/pos' },
      'DATABASE_URL (weak or empty password)',
    ],
    [
      'no REDIS_URL and the default localhost Redis',
      { REDIS_URL: undefined },
      'REDIS_URL (unset, falls back to local Redis)',
    ],
    [
      'a local Redis URL',
      { REDIS_URL: 'redis://:An0ther-Strong-Value@localhost:6379/0' },
      'REDIS_URL (local host)',
    ],
    [
      'a Redis URL without a password',
      { REDIS_URL: 'redis://redis:6379/0' },
      'REDIS_URL (no password)',
    ],
  ])('refuses %s', (_label, over, named) => {
    expect(() => run(over)).toThrow(named);
  });

  it.each([
    [
      'an IPv6 loopback Redis URL',
      { REDIS_URL: 'redis://:An0ther-Strong-Value@[::1]:6379/0' },
      'REDIS_URL (local host)',
    ],
    [
      'a placeholder Redis password in the URL',
      { REDIS_URL: 'redis://:ugpos_redis_secret@redis:6379/0' },
      'REDIS_URL (weak password)',
    ],
    [
      'no URL and no REDIS_PASSWORD on a real host',
      { REDIS_URL: undefined, REDIS_HOST: 'redis' },
      'REDIS_PASSWORD (unset)',
    ],
    [
      'no URL and a placeholder REDIS_PASSWORD',
      { REDIS_URL: undefined, REDIS_HOST: 'redis', REDIS_PASSWORD: 'ugpos_redis_secret' },
      'REDIS_PASSWORD (weak)',
    ],
    [
      'a long placeholder database password',
      { DATABASE_URL: 'postgresql://pos_app:ugpos_dev_secret@db:5432/pos' },
      'DATABASE_URL (weak or empty password)',
    ],
  ])('refuses %s', (_label, over, named) => {
    expect(() => run(over)).toThrow(named);
  });

  it('accepts a password-less URL when REDIS_PASSWORD is strong (the worker uses it)', () => {
    expect(() =>
      run({ REDIS_URL: 'redis://redis:6379/0', REDIS_PASSWORD: 'An0ther-Strong-Value' })
    ).not.toThrow();
  });

  it('still refuses a password-less URL when REDIS_PASSWORD is a placeholder', () => {
    expect(() =>
      run({ REDIS_URL: 'redis://redis:6379/0', REDIS_PASSWORD: 'ugpos_redis_secret' })
    ).toThrow('REDIS_URL (weak password)');
  });

  it('accepts no URL when REDIS_HOST is a real host and REDIS_PASSWORD is strong', () => {
    expect(() =>
      run({ REDIS_URL: undefined, REDIS_HOST: 'redis', REDIS_PASSWORD: 'An0ther-Strong-Value' })
    ).not.toThrow();
  });

  it.each([
    [
      'a ?host= query that points at localhost',
      {
        DATABASE_URL:
          'postgresql://pos_app:S7rong-Passw0rd-Value@db.internal:5432/pos?host=127.0.0.1',
      },
      'DATABASE_URL (local host)',
    ],
    [
      'an empty database host (pg uses PGHOST or localhost)',
      { DATABASE_URL: 'postgres:///pos?password=S7rong-Passw0rd-Value' },
      'DATABASE_URL (no host',
    ],
    [
      'a weak ?password= that overrides the URL password',
      {
        DATABASE_URL:
          'postgresql://pos_app:S7rong-Passw0rd-Value@db.internal:5432/pos?password=short',
      },
      'DATABASE_URL (weak or empty password)',
    ],
    [
      'an empty Redis host, judged by the default REDIS_HOST (localhost)',
      { REDIS_URL: 'redis:///0', REDIS_PASSWORD: 'An0ther-Strong-Value' },
      'REDIS_URL (local host)',
    ],
  ])('refuses %s', (_label, over, named) => {
    expect(() => run(over)).toThrow(named);
  });

  it('accepts an empty Redis host when REDIS_HOST names a real host (the worker uses it)', () => {
    expect(() =>
      run({
        REDIS_URL: 'redis:///0',
        REDIS_HOST: 'redis.internal',
        REDIS_PASSWORD: 'An0ther-Strong-Value',
      })
    ).not.toThrow();
  });

  const GOOD = 'S7rong-Passw0rd-Value';
  it.each([
    [
      'the last duplicate ?host= (localhost last)',
      `postgresql://u:${GOOD}@db.internal/pos?host=db2.internal&host=localhost`,
    ],
    ['a unix socket host in the URL', `postgresql://u:${GOOD}@%2Fvar%2Frun%2Fpostgresql/pos`],
    ['the socket: URL form', 'socket:/var/run/postgresql?db=pos'],
  ])('refuses %s', (_label, url) => {
    expect(() => run({ DATABASE_URL: url })).toThrow(
      /DATABASE_URL \((local host|unix socket|weak)/
    );
  });

  it.each([
    [
      'the last duplicate ?host= wins, a real host last',
      `postgresql://u:${GOOD}@localhost/pos?host=localhost&host=db.internal`,
    ],
    ['?hostaddr= is ignored by pg', `postgresql://u:${GOOD}@db.internal/pos?hostaddr=127.0.0.1`],
    [
      '?database= is ignored (the path is the database)',
      `postgresql://u:${GOOD}@db.internal/pos?database=pos_test`,
    ],
  ])('accepts %s, as pg does', (_label, url) => {
    expect(() => run({ DATABASE_URL: url })).not.toThrow();
  });

  it('decodes a percent-encoded host before judging it (%6Cocalhost is localhost)', () => {
    expect(() => run({ DATABASE_URL: `postgresql://u:${GOOD}@%6Cocalhost/pos` })).toThrow(
      'DATABASE_URL (local host)'
    );
  });

  it('does not print a password or a host from the URL', () => {
    let message = '';
    try {
      run({ DATABASE_URL: 'postgresql://pos_app:abc123@secret-host.internal:5432/pos_test' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('abc123');
    expect(message).not.toContain('secret-host');
  });

  it('accepts a worker with no database at all (DATABASE_URL is optional there)', () => {
    expect(() => run({ DATABASE_URL: undefined })).not.toThrow();
  });
});

describe('worker config import (the real start path)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const stubClean = () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', CLEAN.DATABASE_URL);
    vi.stubEnv('REDIS_URL', CLEAN.REDIS_URL);
  };

  it('throws at import when production carries a DEMO_MAIL_ALLOWLIST', async () => {
    stubClean();
    vi.stubEnv('DEMO_MAIL_ALLOWLIST', 'owner@example.test');

    await expect(import('./index.js')).rejects.toThrow(/Refusing to start: DEMO_MAIL_ALLOWLIST/);
  });

  it('throws at import when production points at a local test database', async () => {
    stubClean();
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres:postgres@localhost:5432/pos_test');

    await expect(import('./index.js')).rejects.toThrow(/DATABASE_URL \(local host\)/);
  });

  it('still imports in production when the environment is clean', async () => {
    stubClean();
    vi.stubEnv('DEMO_MAIL_ALLOWLIST', '');

    const mod = await import('./index.js');
    expect(mod.env.NODE_ENV).toBe('production');
  });
});
