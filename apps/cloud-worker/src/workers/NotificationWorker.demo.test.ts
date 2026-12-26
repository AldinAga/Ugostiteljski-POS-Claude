import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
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

function build(state: 'demo' | 'live' | 'missing', allowlist: string | null = null) {
  const store = new FakeDeliveryStore({
    deliveryId: DELIVERY,
    tenantId: TENANT,
    employeeId: EMPLOYEE,
    tokens: [{ id: 't', token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'ios' }],
  });
  if (state === 'demo') store.demoTenants.add(TENANT);
  if (state === 'missing') store.missingTenants.add(TENANT);
  const push = new ScriptedPushProvider(() => ({ status: 'ok', providerMessageId: 'p' }));
  const email = new ScriptedEmailProvider(() => ({ status: 'sent', providerMessageId: 'e' }));
  const webhook = new ScriptedWebhookProvider(() => ({ status: 'sent', providerMessageId: 'w' }));
  const worker = new NotificationWorker({
    provider: push,
    emailProvider: email,
    webhookProvider: webhook,
    store,
    logger: silentLogger,
    demoMailAllowlist: allowlist,
  });
  return { store, push, email, webhook, worker };
}

const CHANNELS = ['push', 'email', 'webhook'] as const;

describe('NotificationWorker demo tenant block', () => {
  it.each(CHANNELS)(
    'demo tenant: %s never reaches a provider and the row is failed with a reason',
    async (channel) => {
      const { store, push, email, webhook, worker } = build('demo');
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

  it.each(CHANNELS)('control: non-demo tenant still sends %s as before', async (channel) => {
    const { store, worker } = build('live');
    const result = await worker.process(payload(channel), meta);
    expect(result.status).toBe('sent');
    expect(store.deliveries.get(DELIVERY)?.status).toBe('sent');
  });

  it.each(CHANNELS)(
    'a tenant with no row is blocked (fail closed), even with an allowlist: %s',
    async (channel) => {
      const { store, push, email, webhook, worker } = build('missing', ALLOWED);
      await expect(worker.process(payload(channel, ALLOWED), meta)).rejects.toBeInstanceOf(
        UnrecoverableError
      );
      expect(push.sent).toEqual([]);
      expect(email.sent).toEqual([]);
      expect(webhook.sent).toEqual([]);
      expect(store.deliveries.get(DELIVERY)?.error).toMatch(/could not be determined/);
    }
  );

  it('demo tenant: the provider gets the canonical allowlist address, not the job string', async () => {
    const ok = build('demo', ALLOWED);
    const result = await ok.worker.process(payload('email', 'OWNER-Demo@Example.TEST'), meta);
    expect(result.status).toBe('sent');
    expect(ok.email.sent.map((m) => m.to)).toEqual([ALLOWED]);
  });

  it.each([
    ['other@example.test'],
    [`${ALLOWED}\r\n`],
    [`${ALLOWED}\n`],
    [` ${ALLOWED}`],
    ['owner-demo@example.test,other@example.test'],
  ])('demo tenant: e-mail to %j is blocked even with an allowlist', async (to) => {
    const { email, worker } = build('demo', ALLOWED);
    await expect(worker.process(payload('email', to), meta)).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(email.sent).toEqual([]);
  });

  it('demo tenant: a Kelvin-sign look-alike of the allowlist address is blocked', async () => {
    const real = 'kitchen-demo@example.test';
    const { email, worker } = build('demo', real);
    await expect(
      worker.process(payload('email', real.replace('k', 'K')), meta)
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(email.sent).toEqual([]);
  });

  it('demo tenant: no allowlist configured means no e-mail at all', async () => {
    const { email, worker } = build('demo', null);
    await expect(worker.process(payload('email', ALLOWED), meta)).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(email.sent).toEqual([]);
  });

  it('does not overwrite a delivery another attempt already sent', async () => {
    const { store, worker } = build('demo');
    const row = store.deliveries.get(DELIVERY)!;
    row.status = 'sent';
    row.sentAt = new Date();
    await expect(worker.process(payload('webhook'), meta)).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(row.status).toBe('sent');
    expect(row.failedAt).toBeUndefined();
    expect(row.error ?? null).toBeNull();
  });
});
