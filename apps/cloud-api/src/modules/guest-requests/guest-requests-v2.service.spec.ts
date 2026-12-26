import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { GuestRequestsService } from './guest-requests.service';

/**
 * Call-waiter v2 (spec docs/superpowers/specs/call-waiter-design.md, sections 5, 6, 9):
 * `close` after acknowledge and a cooldown after acknowledge, both behind
 * CALL_WAITER_V2_ENABLED. The flag is OFF by default, so with it unset the old behaviour
 * must be byte-for-byte what it was.
 */

const tableRow = {
  number: 5,
  name: null,
  tableActive: true,
  areaActive: true,
  locationId: 'loc-1',
};

/** A drizzle chain whose terminal calls (`limit`, `returning`) pop scripted results in order. */
function scriptedDb(opts: { limits?: unknown[][]; returnings?: unknown[][] }) {
  const limits = [...(opts.limits ?? [])];
  const returnings = [...(opts.returnings ?? [])];
  const chain: any = {
    select: jest.fn(() => chain),
    from: jest.fn(() => chain),
    innerJoin: jest.fn(() => chain),
    where: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => Promise.resolve(limits.shift() ?? [])),
    update: jest.fn(() => chain),
    set: jest.fn(() => chain),
    insert: jest.fn(() => chain),
    values: jest.fn(() => chain),
    onConflictDoNothing: jest.fn(() => chain),
    returning: jest.fn(() => Promise.resolve(returnings.shift() ?? [])),
  };
  return chain;
}

const events: any = {
  emitCreated: jest.fn(),
  emitAcknowledged: jest.fn(),
  emitClosed: jest.fn(),
};

const closedRow = {
  id: 'req-1',
  tenantId: 'tenant-1',
  locationId: 'loc-1',
  tableId: 'table-1',
  type: 'call_waiter',
  status: 'closed',
  createdAt: new Date('2026-12-20T10:00:00Z'),
  acknowledgedAt: new Date('2026-12-20T10:00:20Z'),
  acknowledgedBy: 'emp-1',
  closedAt: new Date('2026-12-20T10:05:00Z'),
  closedReason: 'done',
};

describe('GuestRequestsService call-waiter v2', () => {
  const OLD = process.env.CALL_WAITER_V2_ENABLED;
  afterEach(() => {
    if (OLD === undefined) delete process.env.CALL_WAITER_V2_ENABLED;
    else process.env.CALL_WAITER_V2_ENABLED = OLD;
    jest.clearAllMocks();
  });

  describe('close', () => {
    it('is a 404 while the flag is off, and touches nothing', async () => {
      delete process.env.CALL_WAITER_V2_ENABLED;
      const db = scriptedDb({});
      const service = new GuestRequestsService(db, events);

      await expect(service.close('tenant-1', 'req-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('closes an acknowledged request with the UPDATE as the claim and emits closed', async () => {
      process.env.CALL_WAITER_V2_ENABLED = 'true';
      const db = scriptedDb({ returnings: [[closedRow]], limits: [[tableRow]] });
      const service = new GuestRequestsService(db, events);

      const view = await service.close('tenant-1', 'req-1');

      expect(view.status).toBe('closed');
      expect(view.closedReason).toBe('done');
      expect(db.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'closed', closedReason: 'done' })
      );
      expect(events.emitClosed).toHaveBeenCalledTimes(1);
    });

    it('losing the claim on a request that exists is a 409, an unknown id a 404', async () => {
      process.env.CALL_WAITER_V2_ENABLED = 'true';
      const lost = scriptedDb({ returnings: [[]], limits: [[{ id: 'req-1' }]] });
      await expect(
        new GuestRequestsService(lost, events).close('tenant-1', 'req-1')
      ).rejects.toBeInstanceOf(ConflictException);

      const unknown = scriptedDb({ returnings: [[]], limits: [[]] });
      await expect(
        new GuestRequestsService(unknown, events).close('tenant-1', 'nope')
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('cooldown after acknowledge', () => {
    const recentlyAcked = { acknowledgedAt: new Date(Date.now() - 10_000) };

    it('answers 429 with a retry hint when the same table+type was acknowledged under 60 s ago', async () => {
      process.env.CALL_WAITER_V2_ENABLED = 'true';
      const db = scriptedDb({ limits: [[tableRow], [recentlyAcked]] });
      const service = new GuestRequestsService(db, events);

      const err = await service
        .createForTable({ tenantId: 'tenant-1', tableId: 'table-1', type: 'call_waiter' })
        .catch((e) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(429);
      expect(err.getResponse()).toEqual(
        expect.objectContaining({ retryAfterSeconds: expect.any(Number) })
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('does not apply while the flag is off: the guest can call again right away', async () => {
      delete process.env.CALL_WAITER_V2_ENABLED;
      const inserted = { ...closedRow, status: 'open', acknowledgedAt: null, acknowledgedBy: null };
      const db = scriptedDb({ limits: [[tableRow]], returnings: [[inserted]] });
      const service = new GuestRequestsService(db, events);

      const out = await service.createForTable({
        tenantId: 'tenant-1',
        tableId: 'table-1',
        type: 'call_waiter',
      });

      expect(out.created).toBe(true);
    });
  });
});
