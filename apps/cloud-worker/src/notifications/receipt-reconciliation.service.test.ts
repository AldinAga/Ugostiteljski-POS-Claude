import { describe, it, expect, beforeEach } from 'vitest';
import { PushReceiptService, TransientReceiptError } from './receipt-reconciliation.service.js';
import {
  FakeDeliveryStore,
  RecordingReceiptScheduler,
  ScriptedReceiptProvider,
  silentLogger,
} from './test-support.js';

/**
 * The receipts pass — the ONLY thing that can move a notification_deliveries
 * row from `sent` to `delivered`.
 *
 * An Expo ticket with status 'ok' means Expo accepted the message; these tests
 * pin down what happens once Expo publishes the real per-device receipt.
 */

const DELIVERY = 'delivery-1';
const TENANT = 'tenant-1';

function seedSent(tickets: Array<{ ticketId: string; token: string }>): FakeDeliveryStore {
  const store = new FakeDeliveryStore({ deliveryId: DELIVERY, tenantId: TENANT });
  const row = store.deliveries.get(DELIVERY)!;
  row.status = 'sent';
  row.sentAt = new Date();
  row.providerTickets = tickets;
  return store;
}

const REQUEST = {
  deliveryId: DELIVERY,
  tenantId: TENANT,
  check: 1,
  maxChecks: 3,
  recheckDelayMs: 60_000,
};

let scheduler: RecordingReceiptScheduler;
beforeEach(() => {
  scheduler = new RecordingReceiptScheduler();
});

describe('PushReceiptService', () => {
  it('moves the delivery to delivered when a receipt comes back ok', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'ExponentPushToken[a]' }]);
    const provider = ScriptedReceiptProvider.from({ t1: { status: 'ok' } });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('delivered');
    const row = store.deliveries.get(DELIVERY)!;
    expect(row.status).toBe('delivered');
    expect(row.deliveredAt).toBeInstanceOf(Date);
    // A successful delivery must not leave a stale error on the row.
    expect(row.error).toBeNull();
    expect(scheduler.scheduled).toHaveLength(0);
  });

  it('revokes the device token and fails the delivery on DeviceNotRegistered', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'ExponentPushToken[dead]' }]);
    const provider = ScriptedReceiptProvider.from({
      t1: {
        status: 'error',
        error:
          'Expo receipt error (DeviceNotRegistered): "ExponentPushToken[dead]" is not a registered push notification recipient',
        errorCode: 'DeviceNotRegistered',
      },
    });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('failed');
    expect(result.revokedTokens).toEqual(['ExponentPushToken[dead]']);
    expect(store.revoked.has(`${TENANT}:ExponentPushToken[dead]`)).toBe(true);
    const row = store.deliveries.get(DELIVERY)!;
    expect(row.status).toBe('failed');
    expect(row.failedAt).toBeInstanceOf(Date);
    expect(row.error).toContain('DeviceNotRegistered');
  });

  it('revokes a dead token even when a sibling device did receive the push', async () => {
    // A three-device employee: one dead handset must stop being used, but the
    // delivery itself genuinely reached someone, so it is `delivered`.
    const store = seedSent([
      { ticketId: 't1', token: 'ExponentPushToken[live]' },
      { ticketId: 't2', token: 'ExponentPushToken[dead]' },
    ]);
    const provider = ScriptedReceiptProvider.from({
      t1: { status: 'ok' },
      t2: { status: 'error', error: 'gone', errorCode: 'DeviceNotRegistered' },
    });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('delivered');
    expect(store.revoked.has(`${TENANT}:ExponentPushToken[dead]`)).toBe(true);
    expect(store.revoked.has(`${TENANT}:ExponentPushToken[live]`)).toBe(false);
    expect(store.deliveries.get(DELIVERY)!.status).toBe('delivered');
  });

  it('fails with the provider reason for a non-token receipt error', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = ScriptedReceiptProvider.from({
      t1: {
        status: 'error',
        error: 'Expo receipt error (MessageTooBig): too big',
        errorCode: 'MessageTooBig',
      },
    });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('failed');
    expect(result.revokedTokens).toEqual([]);
    expect(store.revoked.size).toBe(0);
    expect(store.deliveries.get(DELIVERY)!.error).toContain('MessageTooBig');
  });

  it('re-schedules instead of failing when the receipt is not available yet', async () => {
    // Expo publishes receipts some time after the send; an absent ticket id is
    // "ask again later", never a failure.
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = ScriptedReceiptProvider.from({});

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('pending');
    expect(result.pendingTicketIds).toEqual(['t1']);
    // Row untouched: still `sent`, no error written.
    const row = store.deliveries.get(DELIVERY)!;
    expect(row.status).toBe('sent');
    expect(row.failedAt).toBeUndefined();
    expect(row.error).toBeUndefined();
    // And the next poll is queued with the configured delay.
    expect(scheduler.scheduled).toEqual([
      {
        payload: { deliveryId: DELIVERY, tenantId: TENANT, check: 2, maxChecks: 3 },
        delayMs: 60_000,
      },
    ]);
  });

  it('waits for a still-pending ticket rather than failing on an already-errored sibling', async () => {
    const store = seedSent([
      { ticketId: 't1', token: 'tok-a' },
      { ticketId: 't2', token: 'tok-b' },
    ]);
    const provider = ScriptedReceiptProvider.from({
      t1: { status: 'error', error: 'boom', errorCode: 'MessageTooBig' },
    });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('pending');
    expect(result.pendingTicketIds).toEqual(['t2']);
    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
    expect(scheduler.scheduled).toHaveLength(1);
  });

  it('stops polling and leaves the row at sent once the poll budget is exhausted', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = ScriptedReceiptProvider.from({});

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check({
      ...REQUEST,
      check: 3,
      maxChecks: 3,
    });

    // Never learning the outcome is not the same as failing.
    expect(result.status).toBe('abandoned');
    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
    expect(scheduler.scheduled).toHaveLength(0);
  });

  it('does not re-process a delivery that is already delivered', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'ExponentPushToken[dead]' }]);
    store.deliveries.get(DELIVERY)!.status = 'delivered';
    const provider = ScriptedReceiptProvider.from({
      t1: { status: 'error', error: 'gone', errorCode: 'DeviceNotRegistered' },
    });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('skipped');
    // Nothing was even asked of the provider, and nothing was mutated.
    expect(provider.requested).toHaveLength(0);
    expect(store.deliveries.get(DELIVERY)!.status).toBe('delivered');
    expect(store.revoked.size).toBe(0);
    expect(scheduler.scheduled).toHaveLength(0);
  });

  it('does not re-process a delivery that already failed', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    store.deliveries.get(DELIVERY)!.status = 'failed';
    const provider = ScriptedReceiptProvider.from({ t1: { status: 'ok' } });

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('skipped');
    expect(store.deliveries.get(DELIVERY)!.status).toBe('failed');
  });

  it('skips when the row is gone or carries no tickets', async () => {
    const provider = ScriptedReceiptProvider.from({ t1: { status: 'ok' } });

    const empty = new FakeDeliveryStore();
    const gone = await new PushReceiptService(provider, empty, scheduler, silentLogger).check(
      REQUEST
    );
    expect(gone.status).toBe('skipped');

    const noTickets = seedSent([]);
    const result = await new PushReceiptService(provider, noTickets, scheduler, silentLogger).check(
      REQUEST
    );
    expect(result.status).toBe('skipped');
    expect(result.reason).toContain('No provider ticket ids');
  });

  it('throws TransientReceiptError (so BullMQ retries) and touches nothing on a transient lookup failure', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = new ScriptedReceiptProvider(() => ({
      receipts: {},
      transientError: 'Expo receipts HTTP 503: upstream',
    }));

    await expect(
      new PushReceiptService(provider, store, scheduler, silentLogger).check(REQUEST)
    ).rejects.toBeInstanceOf(TransientReceiptError);

    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
    // The retry is BullMQ's job, not a second receipt poll.
    expect(scheduler.scheduled).toHaveLength(0);
  });

  it('abandons (leaving the row at sent) on a permanent lookup failure', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = new ScriptedReceiptProvider(() => ({
      receipts: {},
      permanentError: 'Expo receipts HTTP 401: bad credentials',
    }));

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('abandoned');
    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
    expect(scheduler.scheduled).toHaveLength(0);
  });

  it('skips when the receipt provider is not configured', async () => {
    const store = seedSent([{ ticketId: 't1', token: 'tok' }]);
    const provider = new ScriptedReceiptProvider(
      () => ({ receipts: { t1: { status: 'ok' } } }),
      false
    );

    const result = await new PushReceiptService(provider, store, scheduler, silentLogger).check(
      REQUEST
    );

    expect(result.status).toBe('skipped');
    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
  });
});
