import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from '../orders/local-order.service.js';
import { LocalKdsService, type KdsScope } from './local-kds.service.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

const SCOPE: KdsScope = { tenantId: 'tenant-a', locationId: 'loc-a', deviceId: 'kds-1' };
const T0 = Date.parse('2026-12-22T10:00:00.000Z');

describe('LocalKdsService', () => {
  let db: Database.Database;
  let clock: number;
  let orders: LocalOrderService;
  let kds: LocalKdsService;

  const now = () => new Date(clock);

  /** An order of tenant-a/loc-a with a grill item, a bar item and an unrouted item, sent. */
  function sentOrder(id = 'order-1', tenantId = 'tenant-a') {
    orders.createOrder({
      id,
      tenantId,
      locationId: 'loc-a',
      employeeId: 'emp-1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-22',
    });
    orders.addItem(id, {
      id: `${id}-grill`,
      productName: 'Pljeskavica',
      quantity: 2,
      unitPriceMinor: 50000,
      kitchenStation: 'grill',
      note: 'bez luka',
      modifiers: [{ modifierId: 'm1', name: 'Kajmak', priceDeltaMinor: 5000, quantity: 1 }],
    });
    orders.addItem(id, {
      id: `${id}-bar`,
      productName: 'Cedevita',
      quantity: 1,
      unitPriceMinor: 20000,
      kitchenStation: 'bar',
    });
    orders.addItem(id, {
      id: `${id}-loose`,
      productName: 'Hleb',
      quantity: 1,
      unitPriceMinor: 10000,
    });
    orders.sendToKitchen(id);
  }

  const kdsOutbox = () =>
    db.prepare(`SELECT * FROM outbox WHERE event_type = 'kds.item.bumped.offline'`).all() as Array<{
      id: string;
      aggregate_type: string;
      aggregate_id: string;
      payload: string;
    }>;
  const itemRow = (itemId: string) =>
    db
      .prepare('SELECT status, local_revision, pending_sync FROM local_kds_items WHERE item_id = ?')
      .get(itemId) as { status: string; local_revision: number; pending_sync: number };

  beforeEach(() => {
    clock = T0;
    db = new Database(':memory:');
    runMigrations(db);
    orders = new LocalOrderService(db, logger, { now });
    kds = new LocalKdsService(db, logger, { now });
  });

  afterEach(() => db.close());

  it('sending to the kitchen creates a queued row per item at revision 1, in the same transaction', () => {
    sentOrder();
    expect(itemRow('order-1-grill')).toEqual({
      status: 'queued',
      local_revision: 1,
      pending_sync: 0,
    });
    expect(itemRow('order-1-bar').status).toBe('queued');

    // A send that fails after the seed (the outbox row cannot be written) leaves no kitchen rows.
    orders.createOrder({
      id: 'order-2',
      tenantId: 'tenant-a',
      locationId: 'loc-a',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-22',
    });
    orders.addItem('order-2', { id: 'o2-i', productName: 'X', quantity: 1, unitPriceMinor: 1 });
    db.exec(
      `CREATE TRIGGER no_send BEFORE INSERT ON outbox WHEN NEW.event_type = 'order.sent_to_kitchen.offline'
       BEGIN SELECT RAISE(ABORT, 'no outbox'); END`
    );
    expect(() => orders.sendToKitchen('order-2')).toThrow();
    expect(
      db.prepare(`SELECT COUNT(*) AS c FROM local_kds_items WHERE item_id = 'o2-i'`).get()
    ).toEqual({ c: 0 });
  });

  describe('bump', () => {
    beforeEach(() => sentOrder());

    it('moves the item, logs it and writes ONE outbox row with the #314 payload on the order aggregate', () => {
      const result = kds.bump(SCOPE, 'order-1-grill', {
        orderId: 'order-1',
        toStatus: 'preparing',
      });
      expect(result).toMatchObject({ kind: 'accepted', status: 'preparing', revision: 2 });
      expect(itemRow('order-1-grill')).toEqual({
        status: 'preparing',
        local_revision: 2,
        pending_sync: 1,
      });

      const rows = kdsOutbox();
      expect(rows).toHaveLength(1);
      expect(rows[0].aggregate_type).toBe('order');
      expect(rows[0].aggregate_id).toBe('order-1');
      // Exactly the contract's fields, and nothing else: no localSeq, no clientSeq.
      expect(JSON.parse(rows[0].payload)).toEqual({
        orderId: 'order-1',
        orderItemId: 'order-1-grill',
        toStatus: 'preparing',
        occurredAt: '2026-12-22T10:00:00.000Z',
        baseRevision: 1,
      });

      const log = db.prepare('SELECT * FROM kds_bump_log').all() as Array<Record<string, unknown>>;
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({
        id: rows[0].id, // the outbox id is the eventId the cloud dedupes on
        dedupe_key: 'tenant-a:kds-1:order-1-grill:preparing:1',
        from_status: 'queued',
        base_revision: 1,
        new_revision: 2,
      });
    });

    describe('occurredAt is clampOccurredAt(now, wall clock, trusted floor)', () => {
      const at = (item: string) =>
        JSON.parse(kdsOutbox().find((r) => r.payload.includes(item))!.payload).occurredAt;
      const bumpWith = (item: string, options: ConstructorParameters<typeof LocalKdsService>[2]) =>
        new LocalKdsService(db, logger, { now, ...options }).bump(SCOPE, item, {
          orderId: 'order-1',
          toStatus: 'preparing',
        });

      it('never dates a bump before the trusted floor', () => {
        // The service's own clock is 1 h behind the floor (a till set back): the floor wins.
        bumpWith('order-1-grill', { floorMs: () => T0 + 3600_000 });
        expect(at('order-1-grill')).toBe('2026-12-22T11:00:00.000Z');
        const logged = db
          .prepare(`SELECT occurred_at FROM kds_bump_log WHERE item_id = 'order-1-grill'`)
          .get();
        expect(logged).toEqual({ occurred_at: '2026-12-22T11:00:00.000Z' });
      });

      it('keeps the time when it is above the floor, or when there is no floor yet', () => {
        bumpWith('order-1-grill', { floorMs: () => T0 - 60_000 });
        bumpWith('order-1-bar', { floorMs: () => null });
        expect(at('order-1-grill')).toBe('2026-12-22T10:00:00.000Z');
        expect(at('order-1-bar')).toBe('2026-12-22T10:00:00.000Z');
      });

      it('caps a time more than 5 minutes ahead of the wall clock at wall clock + 5 minutes', () => {
        bumpWith('order-1-grill', { localNow: () => new Date(T0 - 10 * 60_000) });
        bumpWith('order-1-bar', { localNow: () => new Date(T0 - 4 * 60_000) });
        expect(at('order-1-grill')).toBe('2026-12-22T09:55:00.000Z');
        expect(at('order-1-bar')).toBe('2026-12-22T10:00:00.000Z'); // 4 min ahead: inside the tolerance
      });
    });

    it('is idempotent: the same bump twice is one change and one outbox row', () => {
      const input = { orderId: 'order-1', toStatus: 'preparing' as const };
      const first = kds.bump(SCOPE, 'order-1-grill', input);
      const second = kds.bump(SCOPE, 'order-1-grill', input);

      expect(first.kind).toBe('accepted');
      expect(second).toMatchObject({ kind: 'noop', status: 'preparing', revision: 2 });
      expect(kdsOutbox()).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS c FROM kds_bump_log').get()).toEqual({ c: 1 });
      expect(itemRow('order-1-grill').local_revision).toBe(2);
    });

    it('a second screen that taps the same item gets a no-op, not a second event', () => {
      const other: KdsScope = { ...SCOPE, deviceId: 'kds-2' };
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      const late = kds.bump(other, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      expect(late.kind).toBe('noop');
      expect(kdsOutbox()).toHaveLength(1);
    });

    it('only moves forward, and may skip queued to ready', () => {
      const skip = kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      expect(skip).toMatchObject({ kind: 'accepted', status: 'ready', revision: 2 });

      const back = kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
      expect(back).toMatchObject({ kind: 'noop', status: 'ready', revision: 2 });
      expect(itemRow('order-1-grill').status).toBe('ready');
      expect(kdsOutbox()).toHaveLength(1);
    });

    describe('ready again after the cloud answered (a recall happened only in the cloud)', () => {
      const ready = () =>
        kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      const answer = (result: string) =>
        db
          .prepare(`UPDATE kds_bump_log SET sync_result = ? WHERE item_id = 'order-1-grill'`)
          .run(result);
      const bases = () => kdsOutbox().map((r) => JSON.parse(r.payload).baseRevision as number);

      it('a delivered ready followed by ready is a NEW event with the next base revision', () => {
        expect(ready().kind).toBe('accepted');
        answer('delivered:accepted'); // the cloud then recalls it; the local row still says ready
        const again = ready();
        expect(again).toMatchObject({ kind: 'accepted', status: 'ready', revision: 3 });
        expect(bases()).toEqual([1, 2]);
        expect(itemRow('order-1-grill')).toMatchObject({ status: 'ready', pending_sync: 1 });
      });

      it('a double tap before the answer stays one row, and a held answer is not an answer', () => {
        ready();
        expect(ready().kind).toBe('noop'); // unanswered
        answer('held:licence_blocked');
        expect(ready().kind).toBe('noop'); // held = still waiting in the queue
        expect(kdsOutbox()).toHaveLength(1);

        answer('delivered:accepted');
        expect(ready().kind).toBe('accepted');
        expect(ready().kind).toBe('noop'); // the re-sent bump is itself unanswered now
        expect(kdsOutbox()).toHaveLength(2);
      });

      it('every round gets its own key, so a second recall can be ready-ed again too', () => {
        ready();
        answer('delivered:accepted');
        ready();
        answer('delivered:accepted');
        expect(ready().kind).toBe('accepted');
        expect(bases()).toEqual([1, 2, 3]);
      });

      it('never goes backwards: preparing on a ready item stays a no-op even after an answer', () => {
        ready();
        answer('delivered:accepted');
        const back = kds.bump(SCOPE, 'order-1-grill', {
          orderId: 'order-1',
          toStatus: 'preparing',
        });
        expect(back.kind).toBe('noop');
        expect(kdsOutbox()).toHaveLength(1);
      });
    });

    it('the claim is guarded by the REVISION: a stale base revision changes nothing', () => {
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
      // The cloud's snapshot moved the item's revision on without changing its status.
      db.prepare(
        `UPDATE local_kds_items SET local_revision = 5 WHERE item_id = 'order-1-grill'`
      ).run();

      const won = kds.claimStatus(SCOPE, 'order-1-grill', 'preparing', 2, 'ready', clockIso());
      expect(won).toBe(false);
      expect(itemRow('order-1-grill')).toMatchObject({ status: 'preparing', local_revision: 5 });
    });

    it('the claim is guarded by the STATUS: an item that is no longer in the status read is not moved', () => {
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
      const won = kds.claimStatus(SCOPE, 'order-1-grill', 'queued', 2, 'ready', clockIso());
      expect(won).toBe(false);
      expect(itemRow('order-1-grill').status).toBe('preparing');
    });

    it('the status change and the outbox row are one transaction: no outbox row, no new status', () => {
      db.exec(
        `CREATE TRIGGER no_kds_outbox BEFORE INSERT ON outbox WHEN NEW.event_type = 'kds.item.bumped.offline'
         BEGIN SELECT RAISE(ABORT, 'no outbox'); END`
      );
      expect(() =>
        kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' })
      ).toThrow();
      expect(itemRow('order-1-grill')).toEqual({
        status: 'queued',
        local_revision: 1,
        pending_sync: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS c FROM kds_bump_log').get()).toEqual({ c: 0 });
    });

    it('a business key that already exists rolls the whole bump back instead of queueing a second event', () => {
      // As if the guarded UPDATE had been bypassed: the log already holds this exact key.
      db.prepare(
        `INSERT INTO kds_bump_log (id, tenant_id, location_id, device_id, order_id, item_id, from_status,
           to_status, base_revision, new_revision, dedupe_key, occurred_at)
         VALUES ('old', 'tenant-a', 'loc-a', 'kds-1', 'order-1', 'order-1-grill', 'queued', 'preparing', 1, 2, 'k', 'x')`
      ).run();
      const result = kds.bump(SCOPE, 'order-1-grill', {
        orderId: 'order-1',
        toStatus: 'preparing',
      });
      expect(result.kind).toBe('noop');
      expect(itemRow('order-1-grill').status).toBe('queued');
      expect(kdsOutbox()).toHaveLength(0);
    });

    it('does not find an item through the wrong order id', () => {
      expect(
        kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-other', toStatus: 'ready' })
      ).toEqual({
        kind: 'not_found',
      });
    });

    it('refuses a voided item', () => {
      db.prepare(`UPDATE local_order_items SET status = 'voided' WHERE id = 'order-1-grill'`).run();
      expect(kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' })).toEqual({
        kind: 'cancelled',
        code: 'KDS_ITEM_CANCELLED',
      });
      expect(kdsOutbox()).toHaveLength(0);
    });
  });

  describe('tenant scoping', () => {
    beforeEach(() => sentOrder());

    it('another tenant, or another location, can neither see nor bump the item', () => {
      const tenantB: KdsScope = { ...SCOPE, tenantId: 'tenant-b' };
      const locB: KdsScope = { ...SCOPE, locationId: 'loc-b' };
      for (const scope of [tenantB, locB]) {
        expect(kds.itemExists(scope, 'order-1-grill')).toBe(false);
        expect(kds.bump(scope, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' })).toEqual(
          {
            kind: 'not_found',
          }
        );
        expect(kds.board(scope).orders).toEqual([]);
        expect(kds.pendingSyncCount(scope)).toBe(0);
      }
      expect(itemRow('order-1-grill').status).toBe('queued');
      expect(kdsOutbox()).toHaveLength(0);
    });

    it('two tenants with the same item id keep separate rows', () => {
      // Same client-generated id in another tenant (ids are not globally unique across tenants).
      db.prepare(
        `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, station_id, sent_at, updated_at)
         VALUES ('tenant-b', 'order-1-grill', 'loc-a', 'order-1', 'grill', 'x', 'x')`
      ).run();
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      const b = db
        .prepare(
          `SELECT status FROM local_kds_items WHERE tenant_id = 'tenant-b' AND item_id = 'order-1-grill'`
        )
        .get();
      expect(b).toEqual({ status: 'queued' });
    });
  });

  describe('board', () => {
    beforeEach(() => sentOrder());

    it('shows the new state at once after a bump (read-after-write), marked as not yet synced', () => {
      const before = kds.board(SCOPE, { stationId: 'grill' });
      expect(before.orders).toHaveLength(1);
      expect(before.orders[0]).toMatchObject({ orderNumber: 'L-1', orderNumberPending: true });
      expect(before.orders[0].items[0]).toMatchObject({
        id: 'order-1-grill',
        status: 'sent',
        pendingSync: false,
        revision: 1,
        productName: 'Pljeskavica',
        quantity: 2,
        note: 'bez luka',
        modifiers: [{ id: 'm1', name: 'Kajmak', quantity: 1, priceDeltaMinor: 5000 }],
      });

      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
      const after = kds.board(SCOPE, { stationId: 'grill' });
      expect(after.orders[0].items[0]).toMatchObject({
        status: 'preparing',
        pendingSync: true,
        revision: 2,
      });
      expect(after.pendingSyncCount).toBe(1);

      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      const done = kds.board(SCOPE, { stationId: 'grill' });
      expect(done.orders[0].items.map((i) => i.id)).toEqual(['order-1-loose']); // unrouted: still here
      expect(done.orders[0].readyItems[0]).toMatchObject({ id: 'order-1-grill', status: 'ready' });
    });

    it('a ready item ages from when it became ready, not from the order send (T-042)', () => {
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' });
      clock += 180_000;
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      clock += 50_000;
      const ready = kds.board(SCOPE, { stationId: 'grill' }).orders[0].readyItems[0];
      expect(ready.elapsedSeconds).toBe(50);
    });

    it('an item sent WITHOUT a station is on every station board, flagged unrouted, never dropped', () => {
      for (const station of ['bar', 'grill', 'no-such-station']) {
        const board = kds.board(SCOPE, { stationId: station });
        const loose = board.orders[0].items.find((i) => i.id === 'order-1-loose');
        expect(loose, station).toMatchObject({ unrouted: true, kitchenStation: null });
        expect(board.unroutedCount).toBe(1);
      }
      // An empty string is "no station" as well, not a station called "".
      db.prepare(
        `UPDATE local_kds_items SET station_id = '' WHERE item_id = 'order-1-loose'`
      ).run();
      expect(kds.board(SCOPE, { stationId: 'bar' }).orders[0].items.map((i) => i.id)).toContain(
        'order-1-loose'
      );
      // The unfiltered board has it too, and a routed item is not flagged.
      const all = kds.board(SCOPE).orders[0].items;
      expect(all.map((i) => i.id).sort()).toEqual([
        'order-1-bar',
        'order-1-grill',
        'order-1-loose',
      ]);
      expect(all.find((i) => i.id === 'order-1-grill')).toMatchObject({
        unrouted: false,
        kitchenStation: 'grill',
      });
    });

    it('an item routed to ANOTHER station stays off this screen and is counted, not lost', () => {
      const bar = kds.board(SCOPE, { stationId: 'bar' });
      expect(bar.orders[0].items.map((i) => i.id).sort()).toEqual(['order-1-bar', 'order-1-loose']);
      expect(bar.otherStationCount).toBe(1); // the grill item
      expect(kds.board(SCOPE).otherStationCount).toBe(0); // no filter: nothing is "other"
    });

    it('an unrouted item can be bumped from any screen, and the bump is queued like any other', () => {
      const r = kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'ready' });
      expect(r.kind).toBe('accepted');
      const bar = kds.board(SCOPE, { stationId: 'bar' });
      expect(bar.orders[0].readyItems.map((i) => i.id)).toEqual(['order-1-loose']);
    });

    it('a ready item leaves after its short window, and the card with it', () => {
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      kds.bump(SCOPE, 'order-1-bar', { orderId: 'order-1', toStatus: 'ready' });
      kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'ready' });
      expect(kds.board(SCOPE).orders).toHaveLength(1);
      clock = T0 + 301_000;
      expect(kds.board(SCOPE).orders).toEqual([]);
    });

    it('a PAID order stays on the board while its items are in the kitchen, and can still be bumped', () => {
      const total = (
        db
          .prepare(
            `SELECT SUM(line_total_minor) AS t FROM local_order_items WHERE local_order_id = 'order-1'`
          )
          .get() as { t: number }
      ).t;
      orders.recordPayment('order-1', { amountMinor: total });
      const closed = db
        .prepare(`SELECT closed_at FROM local_orders WHERE id = 'order-1'`)
        .get() as {
        closed_at: string | null;
      };
      expect(closed.closed_at).not.toBeNull();

      expect(kds.board(SCOPE, { stationId: 'grill' }).orders).toHaveLength(1);
      expect(
        kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'preparing' }).kind
      ).toBe('accepted');
    });

    it('a voided item leaves the board', () => {
      db.prepare(`UPDATE local_order_items SET status = 'voided' WHERE id = 'order-1-grill'`).run();
      db.prepare(`UPDATE local_order_items SET status = 'voided' WHERE id = 'order-1-loose'`).run();
      expect(kds.board(SCOPE, { stationId: 'grill' }).orders).toEqual([]);
    });

    it.each([
      ['a queued item', null, 'sent'],
      ['a preparing item', 'preparing', 'preparing'],
    ])(
      'an item still open is on the board however long ago it was sent: %s, 30 h later, cloud gone',
      (_name, bumpTo, shown) => {
        if (bumpTo)
          kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: bumpTo as 'preparing' });
        clock = T0 + 30 * 3_600_000; // the cloud board has no age cut, and neither has this one
        const grill = kds
          .board(SCOPE, { stationId: 'grill' })
          .orders[0].items.find((i) => i.id === 'order-1-grill')!;
        expect(grill).toMatchObject({ status: shown, elapsedSeconds: 30 * 3600, slaState: 'ok' });
        expect(kds.board(SCOPE).orders).toHaveLength(1);
      }
    );

    it('a ready item stays for its short window: 299 s on the board, 301 s gone, however old the ticket', () => {
      clock = T0 + 30 * 3_600_000;
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' }); // ready_at = now
      const readyIds = () =>
        kds
          .board(SCOPE, { stationId: 'grill' })
          .orders.flatMap((o) => o.readyItems.map((i) => i.id));
      clock += 299_000;
      expect(readyIds()).toEqual(['order-1-grill']);
      clock += 2_000;
      expect(readyIds()).toEqual([]);
    });

    it('an open item that also sits in the cloud copy is shown once, from the local row, however old', () => {
      const sentAt = new Date(T0).toISOString();
      const cloud = JSON.stringify({
        orders: [
          {
            orderId: 'order-1',
            orderNumber: 61,
            status: 'in_progress',
            type: 'dine_in',
            guestCount: 1,
            tableId: null,
            tableName: null,
            areaName: null,
            note: null,
            openedAt: sentAt,
            items: [
              {
                id: 'order-1-grill',
                productName: 'Pljeskavica',
                variantName: null,
                quantity: 2,
                status: 'sent',
                kitchenStation: 'grill',
                note: null,
                seatNumber: null,
                course: null,
                displayOrder: 0,
                sentAt,
                modifiers: [],
              },
            ],
            readyItems: [],
          },
        ],
      });
      clock = T0 + 29 * 3_600_000;
      expect(kds.mirrorCloudBoard(SCOPE, 'grill', cloud)).toBe(true); // fresh copy, ticket 29 h old
      clock = T0 + 30 * 3_600_000;
      const grill = kds
        .board(SCOPE, { stationId: 'grill', mirrorKey: 'grill' })
        .orders.flatMap((o) => o.items)
        .filter((i) => i.id === 'order-1-grill');
      expect(grill).toHaveLength(1);
      expect(grill[0].mirrored).toBeUndefined(); // the local row won
    });
  });

  describe('a bump the outbox gave up on (dead-lettered or quarantined)', () => {
    const bumpLog = (itemId: string) =>
      db
        .prepare('SELECT id, sync_result FROM kds_bump_log WHERE item_id = ? ORDER BY new_revision')
        .all(itemId) as Array<{ id: string; sync_result: string | null }>;
    const deadLetter = (eventId: string, lastError: string) =>
      db
        .prepare(`UPDATE outbox SET dead_lettered_at = ?, last_error = ? WHERE id = ?`)
        .run('2026-12-22T10:01:00.000Z', lastError, eventId);
    const grillItem = () =>
      kds
        .board(SCOPE, { stationId: 'grill' })
        .orders[0].readyItems.find((i) => i.id === 'order-1-grill')!;
    const deadWarnings = () =>
      logger.warn.mock.calls.filter((c: unknown[]) => String(c[1]).includes('dead-lettered'))
        .length;

    beforeEach(() => {
      sentOrder();
      kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' });
      kds.bump(SCOPE, 'order-1-bar', { orderId: 'order-1', toStatus: 'ready' });
      logger.warn.mockClear();
    });

    it('is no longer pending, is flagged syncFailed, and the log says why, exactly once', () => {
      const [event] = bumpLog('order-1-grill');
      deadLetter(event.id, 'Cloud sync endpoint returned 409: item_cancelled');
      expect(itemRow('order-1-grill').pending_sync).toBe(1); // nothing has looked yet

      const item = grillItem();
      expect(item).toMatchObject({
        status: 'ready', // NOT reverted: the dish was made, the board says the cloud never heard
        pendingSync: false,
        syncFailed: true,
      });
      expect(item.syncFailedReason).toContain('item_cancelled');
      expect(itemRow('order-1-grill').pending_sync).toBe(0);
      expect(bumpLog('order-1-grill')[0].sync_result).toBe(
        'dead_lettered:Cloud sync endpoint returned 409: item_cancelled'
      );
      expect(kds.pendingItems(SCOPE).map((p) => p.itemId)).toEqual(['order-1-bar']);

      // Written once: a later look neither rewrites the verdict nor logs it again.
      db.prepare(`UPDATE outbox SET last_error = 'something else' WHERE id = ?`).run(event.id);
      grillItem();
      kds.pendingSyncCount(SCOPE);
      expect(bumpLog('order-1-grill')[0].sync_result).toContain('item_cancelled');
      expect(deadWarnings()).toBe(1);
    });

    it('a quarantined row (unknown 200 answers) is the same', () => {
      const [event] = bumpLog('order-1-grill');
      deadLetter(event.id, 'Quarantine: Unknown status from the cloud after 5 answers: {"x":1}');
      expect(grillItem()).toMatchObject({ pendingSync: false, syncFailed: true });
      expect(bumpLog('order-1-grill')[0].sync_result).toMatch(/^dead_lettered:Quarantine: /);
    });

    it('leaves every other item alone, and every other tenant', () => {
      const [event] = bumpLog('order-1-grill');
      deadLetter(event.id, 'refused');
      const board = kds.board(SCOPE);
      const bar = board.orders[0].readyItems.find((i) => i.id === 'order-1-bar')!;
      expect(bar).toMatchObject({ pendingSync: true, syncFailed: false, syncFailedReason: null });
      expect(bumpLog('order-1-bar')[0].sync_result).toBeNull();
      expect(board.pendingSyncCount).toBe(1);

      deadLetter(bumpLog('order-1-bar')[0].id, 'refused');
      // Another tenant's look does not reconcile this tenant's rows.
      const other: KdsScope = { ...SCOPE, tenantId: 'tenant-b' };
      kds.board(other);
      expect(itemRow('order-1-bar').pending_sync).toBe(1);
    });

    it('an item with a second bump still waiting stays pending', () => {
      // preparing then ready on a fresh item: the first is dead-lettered, the second still waits.
      kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'preparing' });
      kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'ready' });
      const [first] = bumpLog('order-1-loose');
      deadLetter(first.id, 'refused');
      kds.board(SCOPE);
      expect(itemRow('order-1-loose').pending_sync).toBe(1);
    });

    it('a new tap on the failed item is a new event: pending again, no failure flag', () => {
      deadLetter(bumpLog('order-1-grill')[0].id, 'refused');
      expect(grillItem().syncFailed).toBe(true);
      expect(kds.bump(SCOPE, 'order-1-grill', { orderId: 'order-1', toStatus: 'ready' }).kind).toBe(
        'accepted'
      );
      expect(grillItem()).toMatchObject({ pendingSync: true, syncFailed: false });
    });

    describe.each(['rejected', 'dead-lettered'] as const)(
      'preparing and then ready were both %s',
      (how) => {
        const bases = () => kdsOutbox().map((r) => JSON.parse(r.payload).baseRevision as number);
        const failBoth = () => {
          kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'preparing' });
          kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus: 'ready' });
          for (const event of bumpLog('order-1-loose')) {
            deadLetter(event.id, 'item_cancelled'); // the outbox gave up on it
            // A cloud refusal is also written by the sync answer; dead-lettering alone leaves the
            // verdict for the next board look to write, which a tap must not wait for.
            if (how === 'rejected') {
              db.prepare(
                `UPDATE kds_bump_log SET sync_result = 'rejected:item_cancelled' WHERE id = ?`
              ).run(event.id);
            }
          }
        };

        it.each(['ready', 'preparing'] as const)(
          'a further tap on %s is a NEW event with the next base revision, and the failure clears',
          (toStatus) => {
            failBoth();
            const before = kdsOutbox().length;
            const tap = kds.bump(SCOPE, 'order-1-loose', { orderId: 'order-1', toStatus });
            expect(tap).toMatchObject({ kind: 'accepted', status: toStatus, revision: 4 });
            expect(kdsOutbox()).toHaveLength(before + 1);
            expect(bases().at(-1)).toBe(3);
            expect(itemRow('order-1-loose')).toMatchObject({ status: toStatus, pending_sync: 1 });
            const onBoard = kds
              .board(SCOPE)
              .orders[0].items.concat(kds.board(SCOPE).orders[0].readyItems)
              .find((i) => i.id === 'order-1-loose')!;
            expect(onBoard).toMatchObject({ syncFailed: false, pendingSync: true });
          }
        );
      }
    );

    it('an operator requeue makes it pending again until the cloud answers', () => {
      const [event] = bumpLog('order-1-grill');
      deadLetter(event.id, 'refused');
      expect(grillItem().syncFailed).toBe(true);
      db.prepare(
        `UPDATE outbox SET dead_lettered_at = NULL, rejection_count = 0, next_attempt_at = NULL WHERE id = ?`
      ).run(event.id);
      expect(grillItem()).toMatchObject({ pendingSync: true, syncFailed: false });
      expect(bumpLog('order-1-grill')[0].sync_result).toBeNull();
    });
  });

  function clockIso(): string {
    return new Date(clock).toISOString();
  }
});
