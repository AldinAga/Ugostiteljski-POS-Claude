import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CrashReportDto } from './crash-report.dto';

function validPayload(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    app: 'pos-web',
    appVersion: '0.1.0',
    occurredAt: new Date().toISOString(),
    error: {
      name: 'TypeError',
      message: 'x is not a function',
      stack: 'TypeError: x is not a function\n    at foo (bar.js:1:1)',
    },
    componentStack: '\n    at Till',
    context: {
      route: '/orders/:id',
      userAgent: 'Mozilla/5.0',
      viewport: { width: 1024, height: 768 },
      online: true,
    },
    fingerprint: 'a1b2c3d4',
  };
}

async function validateDto(payload: Record<string, unknown>) {
  // Mirrors main.ts's global ValidationPipe options exactly.
  const instance = plainToInstance(CrashReportDto, payload, {
    enableImplicitConversion: true,
  });
  return validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
}

describe('CrashReportDto validation', () => {
  it('accepts a well-formed payload', async () => {
    const errors = await validateDto(validPayload());
    expect(errors).toHaveLength(0);
  });

  it('rejects an oversized error.message', async () => {
    const payload = validPayload();
    (payload.error as any).message = 'x'.repeat(1001);
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an oversized error.stack', async () => {
    const payload = validPayload();
    (payload.error as any).stack = 'x'.repeat(4001);
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an oversized componentStack', async () => {
    const payload = validPayload();
    payload.componentStack = 'x'.repeat(2001);
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an oversized userAgent', async () => {
    const payload = validPayload();
    (payload.context as any).userAgent = 'x'.repeat(257);
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an unknown app', async () => {
    const payload = validPayload();
    payload.app = 'not-a-real-app';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects schemaVersion !== 1', async () => {
    const payload = validPayload();
    payload.schemaVersion = 2;
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an unknown top-level property', async () => {
    const payload = validPayload();
    (payload as any).extra = { userId: 'not-allowed' };
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an unknown NESTED property inside `error`', async () => {
    const payload = validPayload();
    (payload.error as any).userId = 'sneaky';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an unknown NESTED property inside `context`', async () => {
    const payload = validPayload();
    (payload.context as any).tenantId = 'sneaky-tenant';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an unknown NESTED property inside `context.viewport`', async () => {
    const payload = validPayload();
    (payload.context as any).viewport.devicePixelRatio = 2;
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a future occurredAt beyond the skew ceiling', async () => {
    const payload = validPayload();
    payload.occurredAt = new Date(Date.now() + 60 * 60_000).toISOString(); // +1h
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an absurdly old occurredAt', async () => {
    const payload = validPayload();
    payload.occurredAt = new Date('1970-01-01T00:00:00.000Z').toISOString();
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a legitimately old (queued) occurredAt', async () => {
    const payload = validPayload();
    payload.occurredAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(); // 3 days ago
    const errors = await validateDto(payload);
    expect(errors).toHaveLength(0);
  });

  it('rejects a non-strict-ISO occurredAt', async () => {
    const payload = validPayload();
    payload.occurredAt = '2026/08/25 10:00:00';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a malformed fingerprint (wrong length)', async () => {
    const payload = validPayload();
    payload.fingerprint = 'a1b2c3';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a malformed fingerprint (uppercase hex)', async () => {
    const payload = validPayload();
    payload.fingerprint = 'A1B2C3D4';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a malformed fingerprint (non-hex characters)', async () => {
    const payload = validPayload();
    payload.fingerprint = 'zzzzzzzz';
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects non-finite viewport dimensions', async () => {
    const payload = validPayload();
    (payload.context as any).viewport = { width: Infinity, height: 768 };
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects an absurd viewport dimension', async () => {
    const payload = validPayload();
    (payload.context as any).viewport = { width: 999_999, height: 768 };
    const errors = await validateDto(payload);
    expect(errors.length).toBeGreaterThan(0);
  });
});
