import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';

vi.mock('./index.js', () => ({
  env: { LOG_LEVEL: 'info', LOG_PRETTY: false },
}));

const { REDACT_PATHS } = await import('./logger.js');

/**
 * Proves the ADR-0022 redact paths actually redact -- not just that the
 * list contains the right key names. The module-level `logger` singleton
 * writes to stdout (or pino-pretty), neither easy to intercept here, so
 * this constructs a second pino instance with the SAME `redact` option and
 * a capturing stream instead, and asserts on what it actually writes.
 */
function loggerWithCapture(): { logger: pino.Logger; lines: () => unknown[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[Redacted]' } }, stream);
  return {
    logger,
    lines: () => chunks.map((c) => JSON.parse(c)),
  };
}

describe('cloud-worker REDACT_PATHS', () => {
  it('covers every secret key resolved by resolveWorkerSecrets, bare and under env.*', () => {
    for (const key of [
      'DATABASE_URL',
      'REDIS_URL',
      'REDIS_PASSWORD',
      'EXPO_ACCESS_TOKEN',
      'EMAIL_API_TOKEN',
    ]) {
      expect(REDACT_PATHS).toContain(key);
      expect(REDACT_PATHS).toContain(`env.${key}`);
    }
  });

  it('redacts a bare secret key logged directly', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info({ DATABASE_URL: 'postgres://user:pass@host/db' }, 'test');
    expect((lines()[0] as any).DATABASE_URL).toBe('[Redacted]');
  });

  it('redacts a secret key nested under env', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info({ env: { NODE_ENV: 'production', REDIS_PASSWORD: 'hunter2' } }, 'test');
    const row = lines()[0] as any;
    expect(row.env.REDIS_PASSWORD).toBe('[Redacted]');
    expect(row.env.NODE_ENV).toBe('production');
  });

  it('leaves an unrelated field untouched', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info({ LOG_LEVEL: 'info' }, 'test');
    expect((lines()[0] as any).LOG_LEVEL).toBe('info');
  });
});
