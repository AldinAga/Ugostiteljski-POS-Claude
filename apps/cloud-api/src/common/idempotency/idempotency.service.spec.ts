import { ConflictException } from '@nestjs/common';
import { IN_FLIGHT_STALE_MS, IdempotencyService } from './idempotency.service';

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

  it('a concurrent duplicate that loses the insert race is told the first request is in progress, not a 500 and not a second run', async () => {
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

    await expect(service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a')).rejects.toThrow(
      'IDEMPOTENCY_REQUEST_IN_PROGRESS'
    );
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

    const outcomes = await Promise.allSettled([
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a'),
      service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a'),
    ]);

    // Exactly one may run the handler; the other is told to wait. One row was ever written.
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason.message).toBe('IDEMPOTENCY_REQUEST_IN_PROGRESS');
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

  const reserved = (createdAt: Date) => ({
    id: 'ik-1',
    tenantId: 't1',
    idempotencyKey: 'key-1',
    requestHash: 'hash-a',
    responseStatus: null,
    responseBody: null,
    createdAt,
  });

  it('a key reserved moments ago and not completed answers 409 in progress, never a second run', async () => {
    db.select.mockReturnValueOnce(makeSelectLimit([reserved(new Date())]));
    await expect(service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a')).rejects.toThrow(
      'IDEMPOTENCY_REQUEST_IN_PROGRESS'
    );
    expect(db.update).not.toHaveBeenCalled();
  });

  it('an abandoned reservation (older than the stale limit) is taken over exactly once', async () => {
    const old = new Date(Date.now() - IN_FLIGHT_STALE_MS - 1000);
    db.select.mockReturnValue(makeSelectLimit([reserved(old)]));
    let claims = 0;
    db.update.mockImplementation(() => ({
      set: () => ({
        where: () => ({ returning: async () => (claims++ === 0 ? [{ id: 'ik-1' }] : []) }),
      }),
    }));
    const safe = { replaySafe: true };
    const outcomes = await Promise.allSettled([
      service.checkAndReserve('t1', 'key-1', 'payment.capture', 'hash-a', safe),
      service.checkAndReserve('t1', 'key-1', 'payment.capture', 'hash-a', safe),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
  });

  it('an abandoned reservation of a command that is not replay-safe is NOT run again', async () => {
    const old = new Date(Date.now() - IN_FLIGHT_STALE_MS - 1000);
    db.select.mockReturnValue(makeSelectLimit([reserved(old)]));
    await expect(service.checkAndReserve('t1', 'key-1', 'order.create', 'hash-a')).rejects.toThrow(
      'IDEMPOTENCY_OUTCOME_UNKNOWN'
    );
    expect(db.update).not.toHaveBeenCalled();
  });

  it('release frees only a reservation that has no response yet', async () => {
    const where = jest.fn(() => Promise.resolve([]));
    db.delete = jest.fn(() => ({ where }));
    await service.release('t1', 'key-1', new Date());
    expect(db.delete).toHaveBeenCalled();
    expect(where).toHaveBeenCalledTimes(1);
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
