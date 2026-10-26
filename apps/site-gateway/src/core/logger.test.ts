import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
import { REDACT_PATHS, redactUrl } from './logger.js';
import { createGateway } from './gateway.js';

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

  it('redacts a device credential, a locator token and a ws ticket however they are logged', () => {
    const { logger, lines } = loggerWithCapture();
    logger.info(
      {
        credential: 'c'.repeat(64),
        locatorToken: 'a'.repeat(64),
        ticket: 't-1',
        body: { credential: 'c2', locatorToken: 'l2', ticket: 't-2' },
      },
      'test'
    );
    const row = lines()[0] as any;
    expect(row.credential).toBe('[Redacted]');
    expect(row.locatorToken).toBe('[Redacted]');
    expect(row.ticket).toBe('[Redacted]');
    expect(row.body).toEqual({
      credential: '[Redacted]',
      locatorToken: '[Redacted]',
      ticket: '[Redacted]',
    });
  });
});

describe('redactUrl', () => {
  it('blanks the value of every secret-bearing query parameter and keeps the rest', () => {
    expect(redactUrl('/ws/kds?ticket=abc123&station=s1')).toBe(
      '/ws/kds?ticket=%5BRedacted%5D&station=s1'
    );
    expect(redactUrl('/x?code=K7QM3XPA&kod=K7QM3XPA&token=t&locatorToken=l')).not.toMatch(
      /K7QM3XPA|=t(&|$)|=l$/
    );
    expect(redactUrl('/orders/1')).toBe('/orders/1');
    expect(redactUrl(undefined)).toBe('');
  });

  it('the request-error log never carries a ticket from the URL', async () => {
    const logged: string[] = [];
    const capture = {
      error: (...args: unknown[]) => logged.push(JSON.stringify(args)),
      info: () => {},
      warn: () => {},
      debug: () => {},
    };
    const app = createGateway({} as never, capture);
    app.get('/boom', async () => {
      throw new Error('boom');
    });
    await app.inject({ method: 'GET', url: '/boom?ticket=very-secret-ticket' });
    await app.close();
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain('very-secret-ticket');
  });
});
