import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
import { REDACT_PATHS } from './logger.js';

/**
 * Proves the ADR-0022 redact paths actually redact -- not just that the
 * list contains the right key names. `createLogger` builds its pino
 * instance from process.env-derived config and pino-pretty transport
 * options, neither of which is easy to intercept here, so this constructs
 * a second pino instance with the SAME `redact` option and a capturing
 * stream instead of a transport, and asserts on what it actually writes.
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

describe('site-gateway REDACT_PATHS', () => {
  it('covers every secret key resolved by resolveGatewaySecrets, bare and under config.*', () => {
    for (const key of [
      'DEVICE_CREDENTIAL',
      'GATEWAY_ADMIN_TOKEN',
      'CENTRAL_ADMIN_ROOT_KEYSET',
      'EMPLOYEE_ASSERTION_PUBLIC_KEY',
      'UPDATE_TRUSTED_PUBLIC_KEY',
    ]) {
      expect(REDACT_PATHS).toContain(key);
      expect(REDACT_PATHS).toContain(`config.${key}`);
    }
  });

  it('redacts a bare secret key logged directly', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info({ DEVICE_CREDENTIAL: 'super-secret-value' }, 'test');
    expect(lines()[0]).toMatchObject({ DEVICE_CREDENTIAL: '[Redacted]' });
  });

  it('redacts a secret key nested under config, as main.ts logs it at startup', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info(
      { config: { PORT: 3000, GATEWAY_ADMIN_TOKEN: 'super-secret-token' } },
      'Starting site gateway'
    );
    const row = lines()[0] as any;
    expect(row.config.GATEWAY_ADMIN_TOKEN).toBe('[Redacted]');
    expect(row.config.PORT).toBe(3000);
  });

  it('leaves an unrelated field untouched', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info({ HOST: '0.0.0.0' }, 'test');
    expect((lines()[0] as any).HOST).toBe('0.0.0.0');
  });
});
