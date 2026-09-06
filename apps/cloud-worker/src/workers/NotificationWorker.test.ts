import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { NotificationWorker, type NotificationPayload } from './NotificationWorker.js';
import {
  NoopPushProvider,
  PUSH_NOT_CONFIGURED_ERROR,
} from '../notifications/noop-push.provider.js';
import {
  EMAIL_NOT_CONFIGURED_ERROR,
  NoopEmailProvider,
} from '../notifications/noop-email.provider.js';
import {
  FakeDeliveryStore,
  ScriptedEmailProvider,
  ScriptedWebhookProvider,
  ScriptedPushProvider,
  silentLogger,
} from '../notifications/test-support.js';
import type { JobMetadata } from '../types/jobs.js';

const TENANT = '11111111-1111-1111-1111-111111111111';
const EMPLOYEE = '22222222-2222-2222-2222-222222222222';
const DELIVERY = '33333333-3333-3333-3333-333333333333';
const EVENT = '44444444-4444-4444-4444-444444444444';
const TOKEN = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';

/**
 * The exact job envelope produced by
 * apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts.
 * If that producer changes shape, these tests are where it should break.
 */
function producerPayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    channel: 'push',
    recipient_id: EMPLOYEE,
    tenant_id: TENANT,
    template_id: EVENT,
    variables: {
      title: 'Low stock',
      body: 'Kava < 2kg',
      eventType: 'inventory.low_stock',
      severity: 'warning',
    },
    transport: {
      tokens: [{ token: TOKEN, platform: 'android' }],
      notificationDeliveryId: DELIVERY,
    },
    ...overrides,
  };
}

function metadata(attempt = 1, maxAttempts = 3): JobMetadata {
  return {
    job_id: DELIVERY,
    attempt,
    max_attempts: maxAttempts,
    backoff: { type: 'exponential', delay: 1000 },
    correlation_id: EVENT,
    created_at: new Date().toISOString(),
  };
}

function seededStore(tokens = [{ id: 'tok-1', token: TOKEN, platform: 'android' as const }]) {
  return new FakeDeliveryStore({
    deliveryId: DELIVERY,
    tenantId: TENANT,
    employeeId: EMPLOYEE,
    tokens,
  });
}

describe('NotificationWorker push delivery', () => {
  it('consumes the producer job and reconciles the delivery from queued to sent', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({
      status: 'ok',
      providerMessageId: 'ticket-1',
    }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    expect(store.deliveries.get(DELIVERY)?.status).toBe('queued');

    const result = await worker.process(producerPayload(), metadata());

    expect(result.status).toBe('sent');
    expect(result.accepted_tokens).toBe(1);
    expect(result.provider_message_id).toBe('ticket-1');

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('sent');
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(row?.providerMessageId).toBe('ticket-1');
    expect(row?.error).toBeNull();

    // Title/body were unflattened out of `variables` and the rest forwarded.
    expect(provider.sent[0]?.[0]).toMatchObject({
      token: TOKEN,
      title: 'Low stock',
      body: 'Kava < 2kg',
    });
    expect(provider.sent[0]?.[0]?.data).toMatchObject({
      eventType: 'inventory.low_stock',
      notificationEventId: EVENT,
    });
  });

  it('does NOT report success when no push provider is configured', async () => {
    const store = seededStore();
    const provider = new NoopPushProvider();
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(worker.process(producerPayload(), metadata())).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.status).not.toBe('sent');
    expect(row?.error).toContain(PUSH_NOT_CONFIGURED_ERROR);
    expect(row?.sentAt).toBeUndefined();
  });

  it('revokes a token the provider reports as invalid, and fails the delivery', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({
      status: 'invalid_token',
      error:
        'Expo push error (DeviceNotRegistered): "ExponentPushToken[..]" is not a registered push notification recipient',
    }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(worker.process(producerPayload(), metadata())).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    expect(store.revoked.has(`${TENANT}:${TOKEN}`)).toBe(true);
    expect(await store.listActiveTokens(TENANT, EMPLOYEE)).toHaveLength(0);
    expect(store.deliveries.get(DELIVERY)?.status).toBe('failed');
    expect(store.deliveries.get(DELIVERY)?.error).toContain('DeviceNotRegistered');
  });

  it('keeps a delivery sent when one token is dead but another is accepted', async () => {
    const store = seededStore([
      { id: 'tok-dead', token: 'ExponentPushToken[dead]', platform: 'ios' },
      { id: 'tok-live', token: 'ExponentPushToken[live]', platform: 'android' },
    ]);
    const provider = new ScriptedPushProvider((m) =>
      m.token.includes('dead')
        ? { status: 'invalid_token', error: 'DeviceNotRegistered' }
        : { status: 'ok', providerMessageId: 'ticket-live' }
    );
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    const result = await worker.process(producerPayload(), metadata());

    expect(result.status).toBe('sent');
    expect(result.revoked_tokens).toBe(1);
    expect(store.revoked.has(`${TENANT}:ExponentPushToken[dead]`)).toBe(true);
    expect(store.deliveries.get(DELIVERY)?.status).toBe('sent');
  });

  it('retries a transient failure via BullMQ (recoverable throw, row stays queued)', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({
      status: 'transient_failure',
      error: 'Expo push HTTP 503: upstream unavailable',
    }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    const error = await worker.process(producerPayload(), metadata(1, 3)).catch((e) => e);

    // A plain Error (not UnrecoverableError) is what makes BullMQ reschedule
    // with the job's own exponential backoff.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(String(error.message)).toContain('transiently failed');

    // Still honestly 'queued' — another attempt is coming.
    expect(store.deliveries.get(DELIVERY)?.status).toBe('queued');
  });

  it('marks the delivery failed once the transient retries are exhausted', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({
      status: 'transient_failure',
      error: 'Expo push HTTP 503: upstream unavailable',
    }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(worker.process(producerPayload(), metadata(3, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('after 3 attempt(s)');
    expect(row?.failedAt).toBeInstanceOf(Date);
  });

  it('does not retry a permanent failure', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({
      status: 'permanent_failure',
      error: 'Expo push error (MessageTooBig): message is too big',
    }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    // First attempt of three, yet still unrecoverable: no retry budget burned.
    await expect(worker.process(producerPayload(), metadata(1, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(store.deliveries.get(DELIVERY)?.status).toBe('failed');
    expect(store.deliveries.get(DELIVERY)?.error).toContain('MessageTooBig');
  });

  it('fails without retrying when the employee has no active token at send time', async () => {
    const store = seededStore([]);
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(worker.process(producerPayload(), metadata())).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(provider.sent).toHaveLength(0);
    expect(store.deliveries.get(DELIVERY)?.status).toBe('failed');
    expect(store.deliveries.get(DELIVERY)?.error).toContain('No active');
  });

  it('is idempotent: an already-sent delivery is not re-sent', async () => {
    const store = seededStore();
    store.deliveries.set(DELIVERY, { status: 'sent' });
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    const result = await worker.process(producerPayload(), metadata(2, 3));

    expect(result.status).toBe('skipped');
    expect(provider.sent).toHaveLength(0);
  });

  it('refuses to complete a push job when the database is not configured', async () => {
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));
    const worker = new NotificationWorker({ provider, store: null, logger: silentLogger });

    const error = await worker.process(producerPayload(), metadata()).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(String(error.message)).toContain('DATABASE_URL is not configured');
    expect(provider.sent).toHaveLength(0);
  });

  it('rejects channels cloud-worker never handles (in_app) without retrying', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(
      worker.process(producerPayload({ channel: 'in_app' }), metadata())
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(provider.sent).toHaveLength(0);
  });

  it('rejects an unrecognised future channel without retrying', async () => {
    const store = seededStore();
    const provider = new ScriptedPushProvider(() => ({ status: 'ok' }));
    const worker = new NotificationWorker({ provider, store, logger: silentLogger });

    await expect(
      worker.process(
        producerPayload({ channel: 'sms' as unknown as NotificationPayload['channel'] }),
        metadata()
      )
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(provider.sent).toHaveLength(0);
  });
});

describe('NotificationWorker email delivery', () => {
  /**
   * The exact job envelope produced for email by
   * apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts —
   * the address lives at transport.to and the row to reconcile at
   * transport.notificationDeliveryId, same field as push.
   */
  function emailPayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
    return {
      channel: 'email',
      recipient_id: EMPLOYEE,
      tenant_id: TENANT,
      template_id: EVENT,
      variables: {
        title: 'Low stock',
        body: 'Kava < 2kg',
        eventType: 'inventory.low_stock',
      },
      transport: {
        to: 'manager@example.com',
        notificationDeliveryId: DELIVERY,
      },
      ...overrides,
    };
  }

  function seededEmailStore() {
    return new FakeDeliveryStore({ deliveryId: DELIVERY, tenantId: TENANT, employeeId: EMPLOYEE });
  }

  it('sends via the EmailProvider and reconciles the delivery from queued to sent', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({
      status: 'sent',
      providerMessageId: 'email-ticket-1',
    }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    expect(store.deliveries.get(DELIVERY)?.status).toBe('queued');

    const result = await worker.process(emailPayload(), metadata());

    expect(result.status).toBe('sent');
    expect(result.channel).toBe('email');
    expect(result.provider_message_id).toBe('email-ticket-1');

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('sent');
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(row?.providerMessageId).toBe('email-ticket-1');
    expect(row?.error).toBeNull();

    // Subject/body were unflattened out of `variables`; address from transport.to.
    expect(provider.sent[0]).toMatchObject({
      to: 'manager@example.com',
      subject: 'Low stock',
      body: 'Kava < 2kg',
    });
  });

  it('retries a retryable (5xx/network/timeout) failure via BullMQ and leaves the row queued', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({
      status: 'failed',
      error: 'Email provider HTTP 502: upstream unavailable',
      retryable: true,
    }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    const error = await worker.process(emailPayload(), metadata(1, 3)).catch((e) => e);

    // retryable: true (mirrors an HTTP 5xx / 429 / network error / timeout) is
    // a plain retryable throw, not UnrecoverableError.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(String(error.message)).toContain('upstream unavailable');

    // Still honestly 'queued' — another attempt is coming, so writing
    // 'failed' now would be a lie, and a later markSent() would leave the
    // row carrying BOTH sentAt and failedAt. Same rule as the push path.
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('queued');
    expect(row?.failedAt).toBeUndefined();
    expect(row?.error).toBeUndefined();
  });

  it('a retryable failure that later succeeds leaves a clean sent row (no stale failedAt)', async () => {
    const store = seededEmailStore();
    let attempt = 0;
    const provider = new ScriptedEmailProvider(() => {
      attempt += 1;
      return attempt === 1
        ? { status: 'failed', error: 'Email provider HTTP 429: rate limit', retryable: true }
        : { status: 'sent', providerMessageId: 'email-ticket-2' };
    });
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(worker.process(emailPayload(), metadata(1, 3))).rejects.toBeInstanceOf(Error);
    const result = await worker.process(emailPayload(), metadata(2, 3));

    expect(result.status).toBe('sent');
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('sent');
    expect(row?.sentAt).toBeInstanceOf(Date);
    // The state push can never produce, and email must not either.
    expect(row?.failedAt).toBeUndefined();
  });

  it('marks the delivery failed once the retryable attempts are exhausted', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({
      status: 'failed',
      error: 'Email provider HTTP 502: upstream unavailable',
      retryable: true,
    }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(worker.process(emailPayload(), metadata(3, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('upstream unavailable');
    expect(row?.failedAt).toBeInstanceOf(Date);
  });

  it('does not retry a non-retryable (4xx) provider failure', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({
      status: 'failed',
      error: 'Email provider HTTP 422: invalid recipient',
      retryable: false,
    }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(worker.process(emailPayload(), metadata(1, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('invalid recipient');
    expect(row?.failedAt).toBeInstanceOf(Date);
  });

  it('does NOT report success and does not retry when no email provider is configured (noop default)', async () => {
    const store = seededEmailStore();
    const noop = new NoopEmailProvider();
    let sendCalls = 0;
    const provider: typeof noop = {
      send: async (message) => {
        sendCalls += 1;
        return noop.send(message);
      },
    };
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(worker.process(emailPayload(), metadata(1, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    expect(sendCalls).toBe(1);
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain(EMAIL_NOT_CONFIGURED_ERROR);
  });

  it('fails cleanly on a malformed job missing transport.to, without crashing the worker', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(
      worker.process(emailPayload({ transport: { notificationDeliveryId: DELIVERY } }), metadata())
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(provider.sent).toHaveLength(0);
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('transport.to');
  });

  it('fails cleanly on a malformed job missing transport.notificationDeliveryId, without crashing the worker', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(
      worker.process(emailPayload({ transport: { to: 'manager@example.com' } }), metadata())
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(provider.sent).toHaveLength(0);
    // No delivery id at all means there is no row to even mark failed.
    expect(store.deliveries.get(DELIVERY)?.status).toBe('queued');
  });

  it('is idempotent: an already-sent email delivery is not re-sent', async () => {
    const store = seededEmailStore();
    store.deliveries.set(DELIVERY, { status: 'sent', tenantId: TENANT, employeeId: EMPLOYEE });
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    const result = await worker.process(emailPayload(), metadata(2, 3));

    expect(result.status).toBe('skipped');
    expect(provider.sent).toHaveLength(0);
  });

  it('refuses a job whose delivery row belongs to another tenant, mutating nothing', async () => {
    const store = seededEmailStore();
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(
      worker.process(
        emailPayload({ tenant_id: '99999999-9999-9999-9999-999999999999' }),
        metadata()
      )
    ).rejects.toBeInstanceOf(UnrecoverableError);

    // Nothing sent, and the other tenant's row is untouched — the scope
    // predicate is what makes markFailed a no-op here too.
    expect(provider.sent).toHaveLength(0);
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('queued');
    expect(row?.error).toBeUndefined();
  });

  it('refuses a job whose delivery row does not exist at all, mutating nothing', async () => {
    const store = seededEmailStore();
    store.deliveries.delete(DELIVERY);
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({ emailProvider: provider, store, logger: silentLogger });

    await expect(worker.process(emailPayload(), metadata())).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    expect(provider.sent).toHaveLength(0);
    expect(store.deliveries.size).toBe(0);
  });

  it('refuses to complete an email job when the database is not configured', async () => {
    const provider = new ScriptedEmailProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      emailProvider: provider,
      store: null,
      logger: silentLogger,
    });

    const error = await worker.process(emailPayload(), metadata()).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(String(error.message)).toContain('DATABASE_URL is not configured');
    expect(provider.sent).toHaveLength(0);
  });
});

describe('NotificationWorker webhook delivery', () => {
  /**
   * The exact job envelope produced for webhook by
   * apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts.
   *
   * Note `recipient_id: null`. That is not an oversight in the fixture — a
   * webhook is addressed to the tenant's system, so the producer sends an
   * explicit null and the delivery row it reconciles has employee_id NULL.
   */
  function webhookPayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
    return {
      channel: 'webhook',
      recipient_id: null,
      tenant_id: TENANT,
      template_id: EVENT,
      variables: {
        title: 'Low stock',
        body: 'Kava < 2kg',
        eventType: 'inventory.low_stock',
      },
      transport: {
        url: 'https://tenant.example/hook',
        secret: 'sup3rs3cr3t',
        notificationDeliveryId: DELIVERY,
      },
      ...overrides,
    };
  }

  /**
   * Seeded WITHOUT an employeeId, matching the row cloud-api writes. This also
   * exercises the store's conditional predicate: with no employee in scope it
   * must fall back to (deliveryId, tenantId) rather than matching on undefined.
   */
  function seededWebhookStore() {
    return new FakeDeliveryStore({ deliveryId: DELIVERY, tenantId: TENANT });
  }

  it('sends via the WebhookProvider and reconciles the delivery from queued to sent', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    expect(store.deliveries.get(DELIVERY)?.status).toBe('queued');

    const result = await worker.process(webhookPayload(), metadata());

    expect(result.status).toBe('sent');
    expect(result.channel).toBe('webhook');

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('sent');
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(row?.error).toBeNull();

    // The url and secret are passed through exactly as cloud-api resolved
    // them; the worker must never re-resolve either.
    expect(provider.sent[0]).toMatchObject({
      url: 'https://tenant.example/hook',
      secret: 'sup3rs3cr3t',
    });
    // The body carries the event, unflattened out of `variables`.
    expect(provider.sent[0].payload).toMatchObject({
      event_id: EVENT,
      tenant_id: TENANT,
      title: 'Low stock',
      body: 'Kava < 2kg',
      eventType: 'inventory.low_stock',
    });
  });

  it('retries a retryable failure via BullMQ and leaves the row queued, with no failedAt', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({
      status: 'failed',
      error: 'Webhook endpoint returned HTTP 503: down',
      retryable: true,
    }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    // Attempt 1 of 3: another attempt is scheduled, so the row is genuinely
    // still queued. Writing `failed` here would make it read failed for the
    // whole backoff window, and a later success would leave BOTH sentAt and
    // failedAt set.
    await expect(worker.process(webhookPayload(), metadata(1, 3))).rejects.toThrow('503');

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('queued');
    expect(row?.failedAt).toBeUndefined();
    expect(row?.error).toBeUndefined();
  });

  it('marks the delivery failed once the retryable attempts are exhausted', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({
      status: 'failed',
      error: 'Webhook endpoint returned HTTP 503: down',
      retryable: true,
    }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    await expect(worker.process(webhookPayload(), metadata(3, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.failedAt).toBeInstanceOf(Date);
  });

  it('does not retry a non-retryable (4xx) provider failure', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({
      status: 'failed',
      error: 'Webhook endpoint returned HTTP 422: bad payload',
      retryable: false,
    }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    // Attempt 1 of 3, but permanently doomed: fail the row now rather than
    // spending two more attempts to reach the same answer.
    await expect(worker.process(webhookPayload(), metadata(1, 3))).rejects.toBeInstanceOf(
      UnrecoverableError
    );

    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('422');
  });

  it('fails a job missing its endpoint url without sending anything', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    const malformed = webhookPayload({
      transport: { secret: 's', notificationDeliveryId: DELIVERY },
    });

    await expect(worker.process(malformed, metadata())).rejects.toBeInstanceOf(UnrecoverableError);

    // The row is reachable, so it is failed honestly rather than left queued
    // forever — and nothing was sent.
    expect(provider.sent).toHaveLength(0);
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('transport.url');
  });

  it('never puts the signing secret into the row it fails', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    const malformed = webhookPayload({
      transport: { url: 'https://tenant.example/hook', notificationDeliveryId: DELIVERY },
    });

    await expect(worker.process(malformed, metadata())).rejects.toBeInstanceOf(UnrecoverableError);

    // notification_deliveries.error is readable through the API. The message
    // may name WHICH half is missing, never the value of either.
    const row = store.deliveries.get(DELIVERY);
    expect(row?.error).toContain('transport.secret');
    expect(row?.error).not.toContain('sup3rs3cr3t');
    expect(row?.error).not.toContain('tenant.example');
  });

  it('refuses a job whose delivery row belongs to another tenant, mutating nothing', async () => {
    const store = seededWebhookStore();
    const provider = new ScriptedWebhookProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    const foreign = webhookPayload({ tenant_id: 'some-other-tenant' });

    await expect(worker.process(foreign, metadata())).rejects.toBeInstanceOf(UnrecoverableError);

    expect(provider.sent).toHaveLength(0);
    const row = store.deliveries.get(DELIVERY);
    expect(row?.status).toBe('queued');
    expect(row?.error).toBeUndefined();
  });

  it('skips a re-delivery when the row is already sent, so a retry cannot POST twice', async () => {
    const store = seededWebhookStore();
    store.deliveries.get(DELIVERY)!.status = 'sent';
    const provider = new ScriptedWebhookProvider(() => ({ status: 'sent' }));
    const worker = new NotificationWorker({
      webhookProvider: provider,
      store,
      logger: silentLogger,
    });

    const result = await worker.process(webhookPayload(), metadata(2, 3));

    // This matters more here than for email: the receiving system may create
    // an order or a stock movement from what we send it.
    expect(result.status).toBe('skipped');
    expect(provider.sent).toHaveLength(0);
  });
});
