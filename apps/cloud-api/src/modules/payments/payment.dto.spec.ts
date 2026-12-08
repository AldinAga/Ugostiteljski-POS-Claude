import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateCashMovementDto } from './payment.dto';

// The same options main.ts uses: an unknown field is a 400, so a DTO that forgot idempotencyKey
// would make the till's refund cash-out fail loudly instead of silently losing its key.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const meta: ArgumentMetadata = { type: 'body', metatype: CreateCashMovementDto };
const base = { type: 'refund', amountMinor: 5000 };
const withKey = (idempotencyKey: unknown) => pipe.transform({ ...base, idempotencyKey }, meta);

describe('CreateCashMovementDto idempotencyKey', () => {
  it('accepts a key and keeps it', async () => {
    const out = await withKey('fiscal-refund-cashout:abc');
    expect(out.idempotencyKey).toBe('fiscal-refund-cashout:abc');
  });

  it('stays optional', async () => {
    const out = await pipe.transform(base, meta);
    expect(out.idempotencyKey).toBeUndefined();
  });

  it('refuses an empty key and one longer than the column', async () => {
    await expect(withKey('')).rejects.toBeInstanceOf(BadRequestException);
    await expect(withKey('k'.repeat(101))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('trims the key before it is stored or compared', async () => {
    const out = await withKey('  fiscal-refund-cashout:abc \n');
    expect(out.idempotencyKey).toBe('fiscal-refund-cashout:abc');
  });

  it('refuses a key that is only whitespace', async () => {
    for (const key of [' ', '   ', '\t\n']) {
      await expect(withKey(key)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('accepts the till key shape and the exact length limit, refuses one past it', async () => {
    const uuidKey = 'fiscal-refund-cashout:123e4567-e89b-12d3-a456-426614174000';
    expect((await withKey(uuidKey)).idempotencyKey).toBe(uuidKey);
    const max = 'k'.repeat(100);
    expect((await withKey(max)).idempotencyKey).toBe(max);
    await expect(withKey(max + 'k')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses characters outside letters, digits and - _ : .', async () => {
    for (const key of ['a b', 'a/b', 'a;b', "a'b", 'a\u0000b', 'ključ', 'a%20b', 'a<b>']) {
      await expect(withKey(key)).rejects.toBeInstanceOf(BadRequestException);
    }
    for (const key of ['a-b_c:d.e', 'A1']) {
      expect((await withKey(key)).idempotencyKey).toBe(key);
    }
  });
});
