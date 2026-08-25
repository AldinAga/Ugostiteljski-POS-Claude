import {
  REDACTED,
  isSensitiveFieldName,
  normalizeFieldName,
  redactLogObject,
  redactText,
} from './redaction';

/**
 * An untested redactor is a redactor that does not work. These cases are drawn
 * from what actually reaches cloud-api's logs today: real header names from
 * SyncDeviceAuthGuard and SubscriptionWebhookSignatureService, the real
 * token-in-query-string shape of the KDS WebSocket handshake, the real config
 * keys from config.schema.ts, and the real login body shape from
 * AuthController.
 */
describe('log redaction', () => {
  describe('normalizeFieldName', () => {
    it.each([
      ['Authorization', 'authorization'],
      ['x-device-credential', 'xdevicecredential'],
      ['X_Device_Credential', 'xdevicecredential'],
      ['accessToken', 'accesstoken'],
      ['access_token', 'accesstoken'],
      ['jwt.secret', 'jwtsecret'],
    ])('%s → %s', (input, expected) => {
      expect(normalizeFieldName(input)).toBe(expected);
    });
  });

  describe('isSensitiveFieldName — the real header/field names in this codebase', () => {
    it.each([
      'authorization',
      'Authorization',
      'proxy-authorization',
      'cookie',
      'x-device-credential',
      'deviceCredential',
      'credentialHash',
      'x-webhook-signature',
      'signature',
      'password',
      'passwordHash',
      'pin',
      'pinHash',
      'token',
      'accessToken',
      'refresh_token',
      'jwt',
      'mfaSecret',
      'totpSecret',
      'otp',
      'recoveryCodes',
      'secret',
      'apiKey',
      'privateKey',
      'secretAccessKey',
      'DATABASE_URL',
      'REDIS_URL',
    ])('censors %s', (name) => {
      expect(isSensitiveFieldName(name)).toBe(true);
    });

    it.each([
      'tenantId',
      'correlationId',
      'employeeId',
      'deviceId',
      'statusCode',
      'durationMs',
      'method',
      'path',
      'orderId',
      'keyId', // ENTITLEMENT_KEY_ID is a public key *identifier*, not key material
    ])('leaves %s alone', (name) => {
      expect(isSensitiveFieldName(name)).toBe(false);
    });
  });

  describe('redactText — the value-shaped rules', () => {
    it('strips a JWT out of free text', () => {
      const jwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      const out = redactText(`KDS WS handshake rejected for token ${jwt}`);
      expect(out).not.toContain('eyJ');
      expect(out).toContain(REDACTED);
    });

    it('strips the token from the KDS WebSocket handshake URL', () => {
      const out = redactText('/ws/kds?token=eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig&tenantId=t-1');
      expect(out).toBe(`/ws/kds?token=${REDACTED}&tenantId=t-1`);
      expect(out).toContain('tenantId=t-1'); // non-secret params survive
    });

    it.each(['access_token', 'credential', 'signature', 'sig', 'api_key', 'password', 'otp'])(
      'strips the ?%s= query parameter',
      (param) => {
        expect(redactText(`/api/v1/x?${param}=supersecret`)).toBe(
          `/api/v1/x?${param}=${REDACTED}`
        );
      }
    );

    it('strips an Authorization scheme value but keeps the scheme', () => {
      expect(redactText('Authorization: Bearer abcdef0123456789')).toBe(
        `Authorization: Bearer ${REDACTED}`
      );
      expect(redactText('Basic dXNlcjpwYXNzd29yZA==')).toBe(`Basic ${REDACTED}`);
    });

    it('does not eat things that merely look dotted', () => {
      expect(redactText('drizzle-orm@0.33.0 at src/db/index.ts:12:5')).toBe(
        'drizzle-orm@0.33.0 at src/db/index.ts:12:5'
      );
      expect(redactText('GET /api/v1/orders 200 12ms')).toBe('GET /api/v1/orders 200 12ms');
    });
  });

  describe('redactLogObject', () => {
    it('censors denylisted fields at the top level', () => {
      expect(redactLogObject({ tenantId: 't-1', password: 'hunter2' })).toEqual({
        tenantId: 't-1',
        password: REDACTED,
      });
    });

    it('censors denylisted fields nested arbitrarily deep', () => {
      const out = redactLogObject({
        req: { headers: { authorization: 'Bearer abc', 'x-device-credential': 'dev-secret' } },
      }) as any;
      expect(out.req.headers.authorization).toBe(REDACTED);
      expect(out.req.headers['x-device-credential']).toBe(REDACTED);
    });

    it('censors inside arrays', () => {
      const out = redactLogObject({ devices: [{ deviceId: 'd-1', credential: 'sekrit' }] }) as any;
      expect(out.devices[0]).toEqual({ deviceId: 'd-1', credential: REDACTED });
    });

    it('catches a JWT hiding under an innocuous field name', () => {
      // The case a name-only denylist cannot see.
      const out = redactLogObject({
        note: 'user pasted eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.xyz into the field',
      }) as any;
      expect(out.note).not.toContain('eyJ');
    });

    it('preserves null/undefined so "absent" stays distinguishable from "censored"', () => {
      expect(redactLogObject({ token: null, secret: undefined })).toEqual({
        token: null,
        secret: undefined,
      });
    });

    it('serializes an Error into type/message/stack', () => {
      const err = new Error('relation "orders" does not exist');
      const out = redactLogObject({ err }) as any;
      expect(out.err.type).toBe('Error');
      expect(out.err.message).toBe('relation "orders" does not exist');
      expect(typeof out.err.stack).toBe('string');
    });

    it('censors credentials an error carries as extra properties', () => {
      // The exact shape HTTP client libraries attach to a thrown error.
      const err = Object.assign(new Error('Request failed'), {
        code: 'ECONNREFUSED',
        config: { headers: { authorization: 'Bearer leak-me' } },
      });
      const out = redactLogObject({ err }) as any;
      expect(out.err.code).toBe('ECONNREFUSED'); // useful, kept
      expect(out.err.config.headers.authorization).toBe(REDACTED);
      expect(JSON.stringify(out)).not.toContain('leak-me');
    });

    it('summarizes Buffers rather than dumping bytes', () => {
      const out = redactLogObject({ rawBody: Buffer.from('a webhook payload') }) as any;
      expect(out.rawBody).toBe('[Binary 17 bytes]');
    });

    it('survives a circular record instead of throwing', () => {
      const a: any = { name: 'a' };
      a.self = a;
      expect(() => redactLogObject(a)).not.toThrow();
      expect((redactLogObject(a) as any).self).toBe('[Circular]');
    });

    it('caps depth rather than walking an unbounded graph', () => {
      let deep: any = { secret: 'x' };
      for (let i = 0; i < 20; i++) deep = { nested: deep };
      const out = JSON.stringify(redactLogObject(deep));
      expect(out).toContain('depth limit exceeded');
      expect(out).not.toContain('"x"');
    });

    it('redacts a realistic auth-route log record end to end', () => {
      const record = {
        context: 'AuthController',
        correlationId: 'corr-1',
        tenantId: 't-1',
        method: 'POST',
        path: '/api/v1/auth/login?token=eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.zz',
        body: { username: 'ana', password: '1234', pin: '9999' },
        headers: {
          authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.zz',
          'x-webhook-signature': 'deadbeef',
          'x-correlation-id': 'corr-1',
        },
        mfaSecret: 'JBSWY3DPEHPK3PXP',
      };

      const serialized = JSON.stringify(redactLogObject(record));

      for (const secret of ['1234', '9999', 'deadbeef', 'JBSWY3DPEHPK3PXP', 'eyJ']) {
        expect(serialized).not.toContain(secret);
      }
      // Non-secret correlation/tenancy fields must survive — a redactor that
      // scrubs everything is as useless as one that scrubs nothing.
      expect(serialized).toContain('corr-1');
      expect(serialized).toContain('t-1');
      expect(serialized).toContain('ana');
      expect(serialized).toContain('AuthController');
    });
  });
});
