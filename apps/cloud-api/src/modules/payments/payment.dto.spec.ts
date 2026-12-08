import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateCashMovementDto } from './payment.dto';

// The same options main.ts uses: an unknown field is a 400, so a DTO that forgot idempotencyKey
// would make the till's refund cash-out fail loudly instead of silently losing its key.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const meta: ArgumentMetadata = { type: 'body', metatype: CreateCashMovementDto };
const base = { type: 'refund', amountMinor: 5000 };

describe('CreateCashMovementDto idempotencyKey', () => {
  it('accepts a key and keeps it', async () => {
    const out = await pipe.transform(
      { ...base, idempotencyKey: 'fiscal-refund-cashout:abc' },
      meta
    );
    expect(out.idempotencyKey).toBe('fiscal-refund-cashout:abc');
  });

  it('stays optional', async () => {
    const out = await pipe.transform(base, meta);
    expect(out.idempotencyKey).toBeUndefined();
  });

  it('refuses an empty key and one longer than the column', async () => {
    await expect(pipe.transform({ ...base, idempotencyKey: '' }, meta)).rejects.toBeInstanceOf(
      BadRequestException
    );
    await expect(
      pipe.transform({ ...base, idempotencyKey: 'k'.repeat(101) }, meta)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
