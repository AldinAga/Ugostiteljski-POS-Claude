import { ConflictException } from '@nestjs/common';
import { IdempotencyService } from './idempotency.service';

type Row = Record<string, any>;

function makeSelectLimit(rows: Row[]) {
  return { from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }) };
}

function makeUpdate() {
  const set = jest.fn(() => ({ where: () => Promise.resolve([]) }));
  return { set };
}

describe('IdempotencyService', () => {
  let db: any;
  let service: IdempotencyService;

  beforeEach(() => {
    db = {
      select: jest.fn(),
      insert: jest.fn(),
      update: jest.fn(),
    };
    service = new IdempotencyService(db);
  });

  it('returns null (proceed) on first use of a key', async () => {
    db.select.mockReturnValueOnce(makeSelectLimit([]));
    const insertValues = jest.fn().mockResolvedValue(undefined);
    db.insert.mockReturnValueOnce({ values: insertValues });

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toBeNull();
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 't1', idempotencyKey: 'key-1', commandType: 'order.create', requestHash: 'hash-a' }),
    );
  });

  it('returns the cached response on a repeat request with the same hash', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([{ id: 'ik-1', tenantId: 't1', idempotencyKey: 'key-1', requestHash: 'hash-a', responseStatus: 201, responseBody: { id: 'order-1' } }]),
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toEqual({ status: 201, body: { id: 'order-1' } });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns cached: null when the key is reserved but not yet completed', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([{ id: 'ik-1', tenantId: 't1', idempotencyKey: 'key-1', requestHash: 'hash-a', responseStatus: null, responseBody: null }]),
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toBeNull();
  });

  it('throws a conflict when the same key is reused with a different request hash', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([{ id: 'ik-1', tenantId: 't1', idempotencyKey: 'key-1', requestHash: 'hash-a', responseStatus: 201, responseBody: {} }]),
    );

    await expect(service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-b')).rejects.toBeInstanceOf(ConflictException);
  });

  it('storeResponse updates the row with status and body', async () => {
    const update = makeUpdate();
    db.update.mockReturnValueOnce(update);

    await service.storeResponse('t1', 'key-1', 200, { id: 'order-1' });

    expect(update.set).toHaveBeenCalledWith({ responseStatus: 200, responseBody: { id: 'order-1' } });
  });

  it('hashRequestBody produces a stable sha256 hex digest', () => {
    const a = service.hashRequestBody({ a: 1, b: 2 });
    const b = service.hashRequestBody({ a: 1, b: 2 });
    const c = service.hashRequestBody({ a: 1, b: 3 });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });
});
