import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from '../orders/local-order.service.js';
import { OutboxWorker } from '../outbox-worker.js';
import { createKdsSyncHooks } from './kds-sync-hooks.js';
import { CloudOrderRefusedError, CloudUnreachableError } from '../orders/cloud-order-client.js';
import {
  KDS_BUMP_EVENT_TYPE,
  LocalKdsService,
  syncFailureReason,
  type KdsScope,
} from './local-kds.service.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
const SCOPE: KdsScope = { tenantId: 'tenant-a', locationId: 'loc-a', deviceId: 'kds-1' };

function reply(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe('KDS sync hooks wired to the outbox worker', () => {
  let db: Database.Database;
  let kds: LocalKdsService;
  let snapshot: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = new Database(':memory:');
    runMigrations(db);
    const orders = new LocalOrderService(db, logger);
    kds = new LocalKdsService(db, logger);
    for (const id of ['order-1', 'order-2']) {
      orders.createOrder({
        id,
        tenantId: 'tenant-a',
        locationId: 'loc-a',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-12-22',
      });
      for (const n of ['a', 'b']) {
        orders.addItem(id, {
          id: `${id}-${n}`,
          productName: 'Jelo',
          quantity: 1,
          unitPriceMinor: 100,
          kitchenStation: 'grill',
        });
      }
      orders.sendToKitchen(id);
    }
    snapshot = vi.fn();
  });
  afterEach(() => db.close());

  const bump = (orderId: string, item: string, toStatus: 'preparing' | 'ready' = 'preparing') =>
    kds.bump(SCOPE, `${orderId}-${item}`, { orderId, toStatus });
  const eventId = (itemId: string) =>
    (
      db
        .prepare(`SELECT id FROM kds_bump_log WHERE item_id = ? ORDER BY rowid DESC LIMIT 1`)
        .get(itemId) as { id: string }
    ).id;
  const syncResult = (itemId: string) =>
    (
      db
        .prepare(`SELECT sync_result AS r FROM kds_bump_log WHERE item_id = ? ORDER BY rowid DESC`)
        .get(itemId) as { r: string | null }
    ).r;
  const item = (itemId: string) =>
    db
      .prepare(`SELECT status, pending_sync AS p FROM local_kds_items WHERE item_id = ?`)
      .get(itemId) as { status: string; p: number };
  const outboxRow = (id: string) =>
    db.prepare(`SELECT processed_at, dead_lettered_at FROM outbox WHERE id = ?`).get(id) as any;

  /** One worker poll; `answers` maps an order id to the cloud's reply for its events. */
  async function run(answers: Record<string, unknown>) {
    const fetchMock = vi.fn(async (_u: string, init: any) => {
      const body = JSON.parse(init.body);
      // Orders and items are not KDS events: the worker delivers them only on a valid ack.
      if (body.eventType !== KDS_BUMP_EVENT_TYPE)
        return reply({ status: 'accepted', eventId: body.eventId });
      return reply(answers[body.aggregateId]);
    });
    const hooks = createKdsSyncHooks({ db, logger, cloudOrders: { snapshot } as any });
    const worker = new OutboxWorker(
      db,
      logger,
      {
        syncEndpointUrl: 'https://cloud.example/sync/events',
        random: () => 0,
        onSyncAnswer: hooks.onSyncAnswer,
        onSnapshotRequired: hooks.onSnapshotRequired,
      },
      fetchMock as any
    );
    await worker.pollOnce();
    // The snapshot hook runs in its own pass and the poll does not wait for it.
    await worker.replaySnapshotRequests();
    return worker;
  }
  const requests = () =>
    db
      .prepare(`SELECT event_id, done_at, attempts, last_error FROM outbox_snapshot_requests`)
      .all() as Array<{
      event_id: string;
      done_at: string | null;
      attempts: number;
      last_error: string | null;
    }>;

  it('writes sync_result for delivered, rejected and held, and keeps pending only for held', async () => {
    bump('order-1', 'a');
    bump('order-2', 'a');
    await run({
      'order-1': { status: 'accepted', reason: 'already_applied' },
      'order-2': { status: 'rejected', reason: 'item_cancelled' },
    });
    expect(syncResult('order-1-a')).toBe('delivered:already_applied');
    expect(syncResult('order-2-a')).toBe('rejected:item_cancelled');
    expect(item('order-1-a').p).toBe(0);
    expect(item('order-2-a').p).toBe(0);

    bump('order-1', 'b');
    await run({ 'order-1': { status: 'rejected', reason: 'licence_blocked' } });
    expect(syncResult('order-1-b')).toBe('held:licence_blocked');
    expect(item('order-1-b').p).toBe(1); // still unanswered for good
  });

  describe('a rejection answered by the cloud, as the board shows it', () => {
    const boardItem = (id: string) =>
      kds
        .board(SCOPE)
        .orders.flatMap((o) => [...o.items, ...o.readyItems])
        .find((i) => i.id === id)!;

    it("is syncFailed with the cloud's reason, and no longer pending", async () => {
      bump('order-2', 'a');
      await run({ 'order-2': { status: 'rejected', reason: 'item_cancelled' } });
      expect(boardItem('order-2-a')).toMatchObject({
        pendingSync: false,
        syncFailed: true,
        syncFailedReason: 'item_cancelled',
      });
      // An accepted bump stays clean.
      bump('order-1', 'a');
      await run({ 'order-1': { status: 'accepted' } });
      expect(boardItem('order-1-a')).toMatchObject({ syncFailed: false, syncFailedReason: null });
    });

    it('does not leak the snapshot marker into the reason', async () => {
      snapshot.mockResolvedValue({ items: [] });
      bump('order-2', 'a');
      await run({
        'order-2': { status: 'rejected', reason: 'item_cancelled', snapshotRequired: true },
      });
      expect(syncResult('order-2-a')).toContain(' | snapshot_');
      expect(boardItem('order-2-a').syncFailedReason).toBe('item_cancelled');
    });

    it('is pending again, not failed, once an operator requeues the rejected row', async () => {
      bump('order-2', 'a');
      await run({ 'order-2': { status: 'rejected', reason: 'item_cancelled' } });
      expect(boardItem('order-2-a').syncFailed).toBe(true);
      db.prepare(`UPDATE outbox SET dead_lettered_at = NULL WHERE id = ?`).run(
        eventId('order-2-a')
      );
      expect(boardItem('order-2-a')).toMatchObject({ pendingSync: true, syncFailed: false });
    });
  });

  it('keeps an item pending while an earlier bump of it is still held, however later ones are answered', () => {
    bump('order-1', 'a'); // e1: preparing
    const e1 = eventId('order-1-a');
    bump('order-1', 'a', 'ready'); // e2: ready
    const e2 = eventId('order-1-a');
    const hooks = createKdsSyncHooks({ db, logger, cloudOrders: { snapshot } as any });
    const ctx = (id: string, outcome: 'held-licence' | 'delivered') => ({
      eventId: id,
      eventType: KDS_BUMP_EVENT_TYPE,
      aggregateType: 'order',
      aggregateId: 'order-1',
      payload: null,
      status: '200',
      snapshotRequired: false,
      outcome,
      reason: outcome === 'delivered' ? undefined : 'licence_blocked',
    });
    hooks.onSyncAnswer(ctx(e1, 'held-licence'));
    hooks.onSyncAnswer(ctx(e2, 'delivered'));
    expect(item('order-1-a').p).toBe(1); // e1 is still waiting in the queue

    hooks.onSyncAnswer(ctx(e1, 'delivered')); // the licence is back and e1 is answered
    expect(item('order-1-a').p).toBe(0);
  });

  it('ignores a held non-KDS event (payment) and an unknown event id: nothing is written', () => {
    bump('order-1', 'a');
    const hooks = createKdsSyncHooks({ db, logger, cloudOrders: { snapshot } as any });
    const ctx = (eventType: string, eventId: string) => ({
      eventId,
      eventType,
      aggregateType: 'order',
      aggregateId: 'order-1',
      payload: null,
      status: '402',
      snapshotRequired: false,
      outcome: 'held-licence' as const,
      reason: 'subscription_expired',
    });
    hooks.onSyncAnswer(ctx('payment.recorded.offline', eventId('order-1-a')));
    hooks.onSyncAnswer(ctx(KDS_BUMP_EVENT_TYPE, 'no-such-event'));
    expect(syncResult('order-1-a')).toBeNull();
    expect(item('order-1-a').p).toBe(1);
  });

  it('a failing sync_result update does not undo the delivery and does not stop the snapshot', async () => {
    bump('order-1', 'a');
    db.exec(`CREATE TRIGGER no_log_update BEFORE UPDATE ON kds_bump_log
             BEGIN SELECT RAISE(ABORT, 'log is read-only'); END`);
    snapshot.mockResolvedValue({ items: [] });
    await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    expect(outboxRow(eventId('order-1-a')).processed_at).not.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('fetches the snapshot once per answer, applies it forward-only, and never for held rows', async () => {
    bump('order-1', 'a'); // local preparing
    bump('order-2', 'a');
    snapshot.mockResolvedValue({
      items: [
        { id: 'order-1-a', status: 'ready' }, // ahead of local: applied
        { id: 'order-1-b', status: 'sent' }, // not ahead: left alone
      ],
    });
    await run({
      'order-1': { status: 'accepted', reason: 'superseded', snapshotRequired: true },
      'order-2': { status: 'rejected', reason: 'licence_blocked', snapshotRequired: true },
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledWith('order-1', expect.objectContaining({ timeoutMs: 4000 }));
    expect(item('order-1-a').status).toBe('ready');
    expect(item('order-1-b').status).toBe('queued');
    expect(item('order-2-a').status).toBe('preparing'); // held: no fetch, no change
    expect(syncResult('order-1-a')).toBe('delivered:superseded | snapshot_applied:1');
  });

  it('never moves a row backwards and never over a change the cloud has not answered', async () => {
    bump('order-1', 'a');
    bump('order-1', 'a', 'ready'); // local ready, both answered below
    db.prepare(`UPDATE local_kds_items SET pending_sync = 1 WHERE item_id = 'order-1-b'`).run();
    snapshot.mockResolvedValue({
      items: [
        { id: 'order-1-a', status: 'preparing' }, // behind local
        { id: 'order-1-b', status: 'ready' }, // ahead, but local has an unanswered change
      ],
    });
    await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    expect(item('order-1-a').status).toBe('ready');
    expect(item('order-1-b')).toEqual({ status: 'queued', p: 1 });
  });

  // Pins TODAY's mapping of the snapshot's item status names (contract pending in #314); an
  // unknown name must move nothing.
  it.each([
    ['preparing', 'preparing'],
    ['ready', 'ready'],
    ['served', 'ready'],
    ['cancelled', 'cancelled'],
    ['voided', 'cancelled'],
    ['some_future_status', 'preparing'], // unknown: the local row (preparing after the bump) stays
  ])('snapshot item status %s leaves the local row at %s', async (cloudStatus, expected) => {
    bump('order-1', 'a'); // local preparing, unanswered until the run below
    snapshot.mockResolvedValue({ items: [{ id: 'order-1-a', status: cloudStatus }] });
    await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    expect(item('order-1-a').status).toBe(expected);
  });

  it('records a refused fetch as a failure, leaves the rows alone, keeps the delivery and ends the request', async () => {
    bump('order-1', 'a');
    snapshot.mockRejectedValue(new CloudOrderRefusedError(404, 'order_not_found', 'No such order'));
    await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    expect(outboxRow(eventId('order-1-a')).processed_at).not.toBeNull();
    expect(syncResult('order-1-a')).toContain('snapshot_failed:No such order');
    expect(syncResult('order-1-a')).not.toContain('snapshot_applied');
    expect(item('order-1-a').status).toBe('preparing');
    expect(requests().map((r) => r.done_at === null)).toEqual([false]); // will not change: done
  });

  it('keeps the request pending when the cloud cannot be reached, then finishes it on the retry', async () => {
    bump('order-1', 'a');
    snapshot.mockRejectedValue(new CloudUnreachableError('timeout'));
    const worker = await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    expect(requests()).toMatchObject([{ done_at: null, attempts: 1 }]);
    expect(syncResult('order-1-a')).toContain('snapshot_failed:');

    snapshot.mockResolvedValue({ items: [{ id: 'order-1-a', status: 'ready' }] });
    (worker as any).nextSnapshotReplayAt = 0; // skip the one-minute wait after a failed pass
    await worker.replaySnapshotRequests();
    expect(requests().map((r) => r.done_at === null)).toEqual([false]);
    expect(item('order-1-a').status).toBe('ready');
    // Replaced, not stacked: the failure marker is gone, one applied marker remains.
    expect(syncResult('order-1-a')).toBe('delivered:accepted | snapshot_applied:1');
  });

  it('is idempotent: a second run for the same request changes nothing and stacks no marker', async () => {
    bump('order-1', 'a');
    snapshot.mockResolvedValue({ items: [{ id: 'order-1-a', status: 'ready' }] });
    await run({ 'order-1': { status: 'accepted', snapshotRequired: true } });
    const before = {
      row: db.prepare(`SELECT * FROM local_kds_items WHERE item_id = 'order-1-a'`).get(),
      result: syncResult('order-1-a'),
    };
    const hooks = createKdsSyncHooks({ db, logger, cloudOrders: { snapshot } as any });
    const ctx = {
      eventId: eventId('order-1-a'),
      eventType: KDS_BUMP_EVENT_TYPE,
      aggregateType: 'order',
      aggregateId: 'order-1',
      payload: null,
      status: '200',
      snapshotRequired: true,
      outcome: 'delivered' as const,
    };
    await hooks.onSnapshotRequired(ctx);
    await hooks.onSnapshotRequired(ctx);
    expect(db.prepare(`SELECT * FROM local_kds_items WHERE item_id = 'order-1-a'`).get()).toEqual(
      before.row
    );
    expect(syncResult('order-1-a')!.match(/snapshot_/g)).toHaveLength(1);
    expect(before.result).toContain('snapshot_applied:1');
  });

  it('a retryable rejection stores a request but leaves the bump unanswered and the item pending', async () => {
    bump('order-1', 'a');
    snapshot.mockResolvedValue({ items: [{ id: 'order-1-a', status: 'ready' }] });
    await run({
      'order-1': { status: 'rejected', reason: 'order_not_found', snapshotRequired: true },
    });
    expect(requests()).toHaveLength(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(syncResult('order-1-a')).toBeNull(); // onSyncAnswer is not called for it
    expect(item('order-1-a')).toEqual({ status: 'preparing', p: 1 }); // snapshot skips pending rows
  });
});

describe('syncFailureReason: what the board shows for each stored sync_result', () => {
  it.each([
    ['rejected:item_cancelled', 'item_cancelled'],
    ['rejected:not_found', 'not_found'],
    ['rejected:item_cancelled | snapshot_applied:1', 'item_cancelled'],
    ['dead_lettered:Rejected by the cloud: item_cancelled', 'item_cancelled'],
    ['dead_lettered:Quarantine: unknown cloud answer', 'Quarantine: unknown cloud answer'],
    ['dead_lettered:HTTP 400 bad request', 'HTTP 400 bad request'],
    ['delivered:accepted', null],
    ['held:licence_blocked', null],
    [null, null],
  ])('%s -> %s', (stored, shown) => {
    expect(syncFailureReason(stored)).toBe(shown);
  });
});
