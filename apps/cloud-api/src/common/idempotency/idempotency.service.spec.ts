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

/**
 * INSERT ... ON CONFLICT DO NOTHING ... RETURNING.
 * `returnedRows` empty models the concurrent-duplicate case: the unique
 * (tenant_id, idempotency_key) index swallowed the insert, so no row comes
 * back and nothing throws.
 */
function makeInsert(returnedRows: Row[]) {
  const values = jest.fn();
  const onConflictDoNothing = jest.fn();
  const returning = jest.fn(() => Promise.resolve(returnedRows));
  const api: any = { values, onConflictDoNothing, returning };
  values.mockReturnValue(api);
  onConflictDoNothing.mockReturnValue(api);
  return api;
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
    const insert = makeInsert([{ id: 'ik-1', tenantId: 't1', idempotencyKey: 'key-1' }]);
    db.insert.mockReturnValueOnce(insert);

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toBeNull();
    expect(insert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        idempotencyKey: 'key-1',
        commandType: 'order.create',
        requestHash: 'hash-a',
      })
    );
    // The reservation must be atomic — a bare INSERT would let two concurrent
    // requests race and blow the second one up on the unique index.
    expect(insert.onConflictDoNothing).toHaveBeenCalled();
    expect(insert.returning).toHaveBeenCalled();
  });

  it('a concurrent duplicate that loses the insert race resolves as "already reserved", not a 500', async () => {
    // Both requests saw no existing row (the TOCTOU window)...
    db.select.mockReturnValueOnce(makeSelectLimit([]));
    // ...this one lost: ON CONFLICT DO NOTHING returned no row.
    db.insert.mockReturnValueOnce(makeInsert([]));
    // Read-back of the winner's reservation, still in flight (no response yet).
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: null,
          responseBody: null,
        },
      ])
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toBeNull();
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it("a concurrent duplicate whose winner already completed gets the winner's cached response", async () => {
    db.select.mockReturnValueOnce(makeSelectLimit([]));
    db.insert.mockReturnValueOnce(makeInsert([]));
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: 201,
          responseBody: { id: 'order-1' },
        },
      ])
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toEqual({ status: 201, body: { id: 'order-1' } });
  });

  it('a concurrent duplicate with a different payload still conflicts', async () => {
    db.select.mockReturnValueOnce(makeSelectLimit([]));
    db.insert.mockReturnValueOnce(makeInsert([]));
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: null,
          responseBody: null,
        },
      ])
    );

    await expect(
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-b')
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('two concurrent checkAndReserve calls against one shared row both settle — exactly one reserves', async () => {
    // A single shared "table" both calls race over, with the unique index
    // enforced the way Postgres would.
    const table: Row[] = [];
    db.select.mockImplementation(() =>
      makeSelectLimit(table.filter((r) => r.idempotencyKey === 'key-1'))
    );
    db.insert.mockImplementation(() => {
      const api: any = {
        values: (payload: Row) => {
          api.__payload = { ...payload, responseStatus: null, responseBody: null };
          return api;
        },
        onConflictDoNothing: () => api,
        returning: async () => {
          if (table.some((r) => r.idempotencyKey === api.__payload.idempotencyKey)) return [];
          table.push(api.__payload);
          return [api.__payload];
        },
      };
      return api;
    });

    const [a, b] = await Promise.all([
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a'),
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a'),
    ]);

    // Neither throws, and only one row was ever written.
    expect(a.cached).toBeNull();
    expect(b.cached).toBeNull();
    expect(table).toHaveLength(1);
  });

  it('returns the cached response on a repeat request with the same hash', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: 201,
          responseBody: { id: 'order-1' },
        },
      ])
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toEqual({ status: 201, body: { id: 'order-1' } });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns cached: null when the key is reserved but not yet completed', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: null,
          responseBody: null,
        },
      ])
    );

    const result = await service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a');

    expect(result.cached).toBeNull();
  });

  it('throws a conflict when the same key is reused with a different request hash', async () => {
    db.select.mockReturnValueOnce(
      makeSelectLimit([
        {
          id: 'ik-1',
          tenantId: 't1',
          idempotencyKey: 'key-1',
          requestHash: 'hash-a',
          responseStatus: 201,
          responseBody: {},
        },
      ])
    );

    await expect(
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-b')
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('storeResponse updates the row with status and body', async () => {
    const update = makeUpdate();
    db.update.mockReturnValueOnce(update);

    await service.storeResponse('t1', 'key-1', 200, { id: 'order-1' });

    expect(update.set).toHaveBeenCalledWith({
      responseStatus: 200,
      responseBody: { id: 'order-1' },
    });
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
