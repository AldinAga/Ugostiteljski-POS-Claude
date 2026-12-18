import { UnrecoverableError } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotificationWorker, type NotificationPayload } from './NotificationWorker.js';
import {
  FakeDeliveryStore,
  ScriptedEmailProvider,
  ScriptedPushProvider,
  ScriptedWebhookProvider,
  silentLogger,
} from '../notifications/test-support.js';
import type { JobMetadata } from '../types/jobs.js';

const TENANT = '11111111-1111-1111-1111-111111111111';
const EMPLOYEE = '22222222-2222-2222-2222-222222222222';
const DELIVERY = '33333333-3333-3333-3333-333333333333';
const ALLOWED = 'owner-demo@example.test';

const meta: JobMetadata = {
  job_id: DELIVERY,
  attempt: 1,
  max_attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
  correlation_id: 'c',
  created_at: new Date().toISOString(),
};

function payload(channel: 'push' | 'email' | 'webhook', to?: string): NotificationPayload {
  return {
    channel,
    recipient_id: channel === 'webhook' ? null : EMPLOYEE,
    tenant_id: TENANT,
    template_id: '44444444-4444-4444-4444-444444444444',
    variables: { title: 'T', body: 'B' },
    transport: {
      notificationDeliveryId: DELIVERY,
      tokens: [{ token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'ios' }],
      ...(channel === 'email' ? { to: to ?? 'someone@example.test' } : {}),
      ...(channel === 'webhook' ? { url: 'https://hook.example.test/x', secret: 's' } : {}),
    },
  };
}

function build(demo: boolean) {
  const store = new FakeDeliveryStore({
    deliveryId: DELIVERY,
    tenantId: TENANT,
    employeeId: EMPLOYEE,
    tokens: [{ id: 't', token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'ios' }],
  });
  if (demo) store.demoTenants.add(TENANT);
  const push = new ScriptedPushProvider(() => ({ status: 'ok', providerMessageId: 'p' }));
  const email = new ScriptedEmailProvider(() => ({ status: 'sent', providerMessageId: 'e' }));
  const webhook = new ScriptedWebhookProvider(() => ({ status: 'sent', providerMessageId: 'w' }));
  const worker = new NotificationWorker({
    provider: push,
    emailProvider: email,
    webhookProvider: webhook,
    store,
    logger: silentLogger,
  });
  return { store, push, email, webhook, worker };
}

describe('NotificationWorker demo tenant block', () => {
  const saved = process.env.DEMO_MAIL_ALLOWLIST;
  beforeEach(() => {
    delete process.env.DEMO_MAIL_ALLOWLIST;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DEMO_MAIL_ALLOWLIST;
    else process.env.DEMO_MAIL_ALLOWLIST = saved;
  });

  it.each(['push', 'email', 'webhook'] as const)(
    'demo tenant: %s never reaches a provider and the row is failed with a reason',
    async (channel) => {
      const { store, push, email, webhook, worker } = build(true);
      await expect(worker.process(payload(channel), meta)).rejects.toBeInstanceOf(
        UnrecoverableError
      );
      expect(push.sent).toEqual([]);
      expect(email.sent).toEqual([]);
      expect(webhook.sent).toEqual([]);
      const row = store.deliveries.get(DELIVERY);
      expect(row?.status).toBe('failed');
      expect(row?.sentAt).toBeUndefined();
      expect(row?.error).toMatch(/Demo tenant/);
    }
  );

  it.each(['push', 'email', 'webhook'] as const)(
    'control: non-demo tenant still sends %s as before',
    async (channel) => {
      const { store, worker } = build(false);
      const result = await worker.process(payload(channel), meta);
      expect(result.status).toBe('sent');
      expect(store.deliveries.get(DELIVERY)?.status).toBe('sent');
    }
  );

  it('demo tenant: e-mail to the allowlisted address is sent, any other is blocked', async () => {
    process.env.DEMO_MAIL_ALLOWLIST = ALLOWED.toUpperCase();
    const ok = build(true);
    expect((await ok.worker.process(payload('email', ALLOWED), meta)).status).toBe('sent');
    expect(ok.email.sent).toHaveLength(1);

    const blocked = build(true);
    await expect(
      blocked.worker.process(payload('email', 'other@example.test'), meta)
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(blocked.email.sent).toEqual([]);
  });
});
