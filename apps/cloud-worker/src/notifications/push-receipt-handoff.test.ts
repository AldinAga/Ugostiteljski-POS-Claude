import { describe, it, expect } from 'vitest';
import { PushDeliveryService } from './push-delivery.service.js';
import {
  FakeDeliveryStore,
  RecordingReceiptScheduler,
  ScriptedPushProvider,
  silentLogger,
} from './test-support.js';

/**
 * The handoff from the SEND pass to the RECEIPTS pass.
 *
 * A send can only honestly reach `sent`; `delivered` needs the delayed receipt
 * poll. That poll can only exist if the send persisted every (ticket id,
 * token) pair and enqueued the first delayed job — which is what these tests
 * pin down.
 */

const DELIVERY = 'delivery-1';
const TENANT = 'tenant-1';
const EMPLOYEE = 'employee-1';

function fixture(tokens: string[]) {
  return new FakeDeliveryStore({
    deliveryId: DELIVERY,
    tenantId: TENANT,
    employeeId: EMPLOYEE,
    tokens: tokens.map((token, i) => ({ id: `pt-${i}`, token, platform: 'android' as const })),
  });
}

const REQUEST = {
  deliveryId: DELIVERY,
  tenantId: TENANT,
  employeeId: EMPLOYEE,
  title: 'T',
  body: 'B',
  data: {},
  attempt: 1,
  maxAttempts: 3,
};

describe('PushDeliveryService -> receipts handoff', () => {
  it('persists one ticket per accepted token and schedules the first receipt poll', async () => {
    const store = fixture(['ExponentPushToken[a]', 'ExponentPushToken[b]']);
    const scheduler = new RecordingReceiptScheduler();
    const provider = new ScriptedPushProvider((m) => ({
      status: 'ok',
      providerMessageId: `ticket-for-${m.token}`,
    }));

    const result = await new PushDeliveryService(provider, store, silentLogger, scheduler, {
      firstDelayMs: 900_000,
      maxChecks: 12,
    }).deliver(REQUEST);

    expect(result.status).toBe('sent');
    expect(result.receiptCheckScheduled).toBe(true);

    // Every accepted token gets its own ticket — provider_message_id alone
    // only ever holds the first, which is why the column exists.
    expect(
      await store.getProviderTickets({
        deliveryId: DELIVERY,
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      })
    ).toEqual([
      { ticketId: 'ticket-for-ExponentPushToken[a]', token: 'ExponentPushToken[a]' },
      { ticketId: 'ticket-for-ExponentPushToken[b]', token: 'ExponentPushToken[b]' },
    ]);
    expect(store.deliveries.get(DELIVERY)!.providerMessageId).toBe(
      'ticket-for-ExponentPushToken[a]'
    );

    // BullMQ delayed job, not a hand-rolled timer.
    expect(scheduler.scheduled).toEqual([
      {
        payload: { deliveryId: DELIVERY, tenantId: TENANT, check: 1, maxChecks: 12 },
        delayMs: 900_000,
      },
    ]);
  });

  it('does not schedule anything when the provider returned no ticket id', async () => {
    const store = fixture(['tok']);
    const scheduler = new RecordingReceiptScheduler();
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));

    const result = await new PushDeliveryService(provider, store, silentLogger, scheduler).deliver(
      REQUEST
    );

    expect(result.status).toBe('sent');
    expect(result.receiptCheckScheduled).toBe(false);
    expect(scheduler.scheduled).toHaveLength(0);
    expect(
      await store.getProviderTickets({
        deliveryId: DELIVERY,
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      })
    ).toEqual([]);
  });

  it('still reports sent when scheduling the receipts poll fails', async () => {
    // The push really was accepted. Losing the follow-up poll must not turn a
    // successful send into a failure (a retry would re-send).
    const store = fixture(['tok']);
    const provider = new ScriptedPushProvider(() => ({ status: 'ok', providerMessageId: 't1' }));
    const brokenScheduler = {
      async schedule() {
        throw new Error('redis is down');
      },
    };

    const result = await new PushDeliveryService(
      provider,
      store,
      silentLogger,
      brokenScheduler
    ).deliver(REQUEST);

    expect(result.status).toBe('sent');
    expect(result.receiptCheckScheduled).toBe(false);
    expect(store.deliveries.get(DELIVERY)!.status).toBe('sent');
  });

  it('sends without a scheduler at all (delivered simply stays unreachable)', async () => {
    const store = fixture(['tok']);
    const provider = new ScriptedPushProvider(() => ({ status: 'ok', providerMessageId: 't1' }));

    const result = await new PushDeliveryService(provider, store, silentLogger).deliver(REQUEST);

    expect(result.status).toBe('sent');
    expect(result.receiptCheckScheduled).toBe(false);
    // Tickets are still persisted, so an operator can reconcile out of band.
    expect(
      await store.getProviderTickets({
        deliveryId: DELIVERY,
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      })
    ).toEqual([{ ticketId: 't1', token: 'tok' }]);
  });
});
