import { Logger } from '@nestjs/common';
import { Writable } from 'node:stream';
import { createRootLogger, shouldUsePrettyTransport } from './logger.factory';
import { PinoLoggerService, looksLikeStack } from './pino-logger.service';
import { REDACTED } from './redaction';

/** Collects the newline-delimited JSON records the logger writes. */
function makeSink() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return {
    stream,
    records: () =>
      lines
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, any>),
  };
}

function makeLogger(appEnv: 'development' | 'test' | 'production' = 'test') {
  const sink = makeSink();
  const service = new PinoLoggerService(
    createRootLogger({
      appEnv,
      logLevel: 'trace',
      version: '1.2.3',
      commit: 'abc1234',
      destination: sink.stream,
    })
  );
  return { service, records: sink.records };
}

describe('createRootLogger — JSON shape', () => {
  it('emits one JSON object per line with the agreed field set', () => {
    const { service, records } = makeLogger();
    service.log('Server listening on port 3000', 'Bootstrap');

    const [record] = records();
    expect(record).toEqual(
      expect.objectContaining({
        level: 'info',
        service: 'cloud-api',
        env: 'test',
        version: '1.2.3',
        commit: 'abc1234',
        context: 'Bootstrap',
        msg: 'Server listening on port 3000',
      })
    );
    // ISO-8601, not epoch millis — every aggregator parses this without config.
    expect(record.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('uses level labels, not pino numeric levels', () => {
    const { service, records } = makeLogger();
    service.log('a');
    service.warn('b');
    service.error('c');
    service.debug('d');
    service.verbose('e');
    service.fatal('f');
    expect(records().map((r) => r.level)).toEqual([
      'info',
      'warn',
      'error',
      'debug',
      'trace',
      'fatal',
    ]);
  });
});

describe('shouldUsePrettyTransport — APP_ENV gating', () => {
  it('pretty-prints in development only', () => {
    expect(shouldUsePrettyTransport('development')).toBe(true);
    expect(shouldUsePrettyTransport('test')).toBe(false);
    expect(shouldUsePrettyTransport('staging')).toBe(false);
    expect(shouldUsePrettyTransport('production')).toBe(false);
  });

  it('lets LOG_PRETTY override in both directions outside production', () => {
    expect(shouldUsePrettyTransport('development', 'false')).toBe(false);
    expect(shouldUsePrettyTransport('test', 'true')).toBe(true);
  });

  it('fails loudly rather than pretty-printing in production', () => {
    // Same posture as JWT_SECRET in auth.module.ts and
    // CENTRAL_MFA_ENCRYPTION_KEY in mfa-encryption.service.ts.
    expect(() => shouldUsePrettyTransport('production', 'true')).toThrow(/APP_ENV=production/);
  });

  it('APP_ENV=test — the e2e suite setting — gets machine-readable JSON', () => {
    // test/setup-e2e.ts sets APP_ENV=test. pino-pretty is a worker-thread
    // transport that jest cannot tear down cleanly, so this must stay false.
    expect(shouldUsePrettyTransport('test', undefined)).toBe(false);
  });
});

describe('PinoLoggerService — the error(message, stack, context) contract', () => {
  it('puts a context object in FIELDS, never in the stack slot', () => {
    // The defect: Nest's second positional argument is a string stack trace.
    // Passing an object there stringified it to `[object Object]` and consumed
    // the slot the real stack needed.
    const { service, records } = makeLogger();
    service.error('GET /api/v1/orders 500 12ms', {
      correlationId: 'corr-1',
      statusCode: 500,
      durationMs: 12,
    });

    const [record] = records();
    expect(record.correlationId).toBe('corr-1');
    expect(record.statusCode).toBe(500);
    expect(record.durationMs).toBe(12);
    expect(JSON.stringify(record)).not.toContain('[object Object]');
  });

  it('keeps a real string stack under err.stack', () => {
    const { service, records } = makeLogger();
    const stack = 'Error: boom\n    at foo (/app/src/x.ts:1:1)';
    service.error('boom', stack, 'OrderService');

    const [record] = records();
    expect(record.err.stack).toBe(stack);
    expect(record.context).toBe('OrderService');
  });

  it('serializes an Error argument with type, message and stack', () => {
    const { service, records } = makeLogger();
    const err = Object.assign(new Error('relation "orders" does not exist'), { code: '42P01' });
    service.error('QueryFailed', err, 'ErrorFilter');

    const [record] = records();
    expect(record.err.type).toBe('Error');
    expect(record.err.message).toBe('relation "orders" does not exist');
    expect(record.err.stack).toContain('relation "orders" does not exist');
    expect(record.err.code).toBe('42P01');
    expect(record.context).toBe('ErrorFilter');
  });

  it('handles logger.error(errorInstance) with no message', () => {
    const { service, records } = makeLogger();
    service.error(new Error('bare'));
    const [record] = records();
    expect(record.msg).toBe('bare');
    expect(record.err.type).toBe('Error');
  });

  it('accepts an Error AND a fields object together', () => {
    const { service, records } = makeLogger();
    service.error('failed', new Error('inner'), { correlationId: 'c-9' }, 'ErrorFilter');

    const [record] = records();
    expect(record.err.message).toBe('inner');
    expect(record.correlationId).toBe('c-9');
    expect(record.context).toBe('ErrorFilter');
  });

  it('distinguishes a stack string from a context label', () => {
    expect(looksLikeStack('Error: x\n    at y (/a.ts:1:1)')).toBe(true);
    expect(looksLikeStack('OrderService')).toBe(false);
    expect(looksLikeStack('HTTP')).toBe(false);
  });
});

describe('PinoLoggerService — redaction', () => {
  it('scrubs secrets out of the structured fields', () => {
    const { service, records } = makeLogger();
    service.warn('device rejected', {
      deviceId: 'dev-1',
      headers: { authorization: 'Bearer abc123456', 'x-device-credential': 'raw-credential' },
    });

    const line = JSON.stringify(records()[0]);
    expect(line).not.toContain('raw-credential');
    expect(line).not.toContain('abc123456');
    expect(line).toContain(REDACTED);
    expect(line).toContain('dev-1');
  });

  it('scrubs secrets out of the MESSAGE, which pino formatters never see', () => {
    const { service, records } = makeLogger();
    service.warn(
      'KDS WS handshake rejected: /ws/kds?token=eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig'
    );

    const [record] = records();
    expect(record.msg).not.toContain('eyJ');
    expect(record.msg).toContain(REDACTED);
  });
});

describe('PinoLoggerService — wired through Nest\'s Logger', () => {
  afterEach(() => {
    Logger.overrideLogger(false);
  });

  it('routes `new Logger(ctx)` calls into the JSON stream with the context set', () => {
    // This is what NestFactory.create({ logger }) does app-wide, and it is the
    // path every existing `new Logger('SomeService')` in cloud-api takes.
    const { service, records } = makeLogger();
    Logger.overrideLogger(service);

    const nestLogger = new Logger('OrderService');
    nestLogger.error('Failed to apply order.created.offline', { clientOrderId: 'co-1' });

    const [record] = records();
    expect(record.context).toBe('OrderService');
    expect(record.clientOrderId).toBe('co-1');
    expect(record.level).toBe('error');
  });
});
