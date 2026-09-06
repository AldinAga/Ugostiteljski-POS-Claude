import { Test } from '@nestjs/testing';

const queueClose = jest.fn().mockResolvedValue(undefined);
const queueAdd = jest.fn().mockResolvedValue({ id: 'job-1' });
const redisDisconnect = jest.fn();

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: queueAdd, close: queueClose })),
}));

jest.mock('ioredis', () => {
  const ctor = jest.fn().mockImplementation(() => ({ disconnect: redisDisconnect }));
  return { __esModule: true, default: ctor, Redis: ctor };
});

// Imported after the mocks so the constructor never opens a real connection.
import { BullMqNotificationQueueProvider } from './bullmq-queue.provider';
import { NOTIFICATION_QUEUE_PROVIDER } from '../notification-dispatch.service';

describe('BullMqNotificationQueueProvider — shutdown', () => {
  beforeEach(() => {
    queueClose.mockClear();
    queueAdd.mockClear();
    redisDisconnect.mockClear();
  });

  it('implements NestJS OnModuleDestroy', () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');
    expect(typeof (provider as any).onModuleDestroy).toBe('function');
  });

  it('onModuleDestroy closes the BullMQ queue and disconnects the redis client', async () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await provider.onModuleDestroy();

    expect(queueClose).toHaveBeenCalledTimes(1);
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
  });

  it('is idempotent — a second close does not re-close the connection', async () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await provider.onModuleDestroy();
    await provider.close();

    expect(queueClose).toHaveBeenCalledTimes(1);
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
  });

  it('a queue.close() failure still disconnects the redis client (no leaked socket)', async () => {
    queueClose.mockRejectedValueOnce(new Error('redis gone'));
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await expect(provider.onModuleDestroy()).resolves.toBeUndefined();
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
  });

  /**
   * The provider is registered with `useFactory` (notifications.module.ts).
   * This proves Nest still fires lifecycle hooks on a factory-produced
   * instance — the assumption the fix depends on — rather than only on
   * class providers.
   */
  it('Nest invokes onModuleDestroy on the instance returned by a useFactory provider', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        {
          provide: NOTIFICATION_QUEUE_PROVIDER,
          useFactory: () => new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:'),
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    await app.init();
    expect(queueClose).not.toHaveBeenCalled();

    await app.close();

    expect(queueClose).toHaveBeenCalledTimes(1);
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('BullMqNotificationQueueProvider — enqueue job shape', () => {
  beforeEach(() => {
    queueAdd.mockClear();
  });

  it('enqueues a push job under job name "notification:push" with tokens in transport', async () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await provider.enqueue({
      channel: 'push',
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
      notificationEventId: 'evt-1',
      notificationDeliveryId: 'del-1',
      title: 'Ticket kasni',
      body: 'body',
      data: { eventType: 'kds.ticket_late' },
      tokens: [{ token: 'abc', platform: 'android' }],
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [jobName, jobData] = queueAdd.mock.calls[0];
    expect(jobName).toBe('notification:push');
    expect(jobData).toMatchObject({
      type: 'notification:push',
      payload: {
        channel: 'push',
        recipient_id: 'emp-1',
        tenant_id: 'tenant-1',
        template_id: 'evt-1',
        // `variables` is the flattened `{ title, body, ...data }` the consumer
        // (cloud-worker NotificationWorker.splitVariables) pulls title/body
        // back out of. Asserted here so the two sides pin the same contract:
        // without it, a producer that stopped flattening would ship every
        // notification with a default subject and an empty body silently.
        variables: {
          title: 'Ticket kasni',
          body: 'body',
          eventType: 'kds.ticket_late',
        },
        transport: {
          tokens: [{ token: 'abc', platform: 'android' }],
          notificationDeliveryId: 'del-1',
        },
      },
    });
    expect(jobData.payload.variables).toEqual({
      title: 'Ticket kasni',
      body: 'body',
      eventType: 'kds.ticket_late',
    });
  });

  it('enqueues an email job under the reserved job name "notification:email" with the address at transport.to', async () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await provider.enqueue({
      channel: 'email',
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
      notificationEventId: 'evt-1',
      notificationDeliveryId: 'del-2',
      title: 'Low revenue',
      body: 'body',
      data: { eventType: 'sales.revenue_below_threshold' },
      to: 'employee@example.com',
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [jobName, jobData] = queueAdd.mock.calls[0];
    expect(jobName).toBe('notification:email');
    expect(jobData).toMatchObject({
      type: 'notification:email',
      payload: {
        channel: 'email',
        recipient_id: 'emp-1',
        tenant_id: 'tenant-1',
        template_id: 'evt-1',
        // Same contract as push: cloud-worker's email path derives the SUBJECT
        // from variables.title and the BODY from variables.body. If this stops
        // being flattened, every email ships as "Notification" with an empty
        // body — this assertion is what catches that.
        variables: {
          title: 'Low revenue',
          body: 'body',
          eventType: 'sales.revenue_below_threshold',
        },
        transport: { to: 'employee@example.com', notificationDeliveryId: 'del-2' },
      },
    });
    expect(jobData.payload.variables).toEqual({
      title: 'Low revenue',
      body: 'body',
      eventType: 'sales.revenue_below_threshold',
    });
    // No push-only `tokens` field should leak into an email job's transport.
    expect(jobData.payload.transport.tokens).toBeUndefined();
  });

  it('enqueues a webhook job under "notification:webhook" with the endpoint at transport.url and a null recipient', async () => {
    const provider = new BullMqNotificationQueueProvider('redis://localhost:6379', 'test:');

    await provider.enqueue({
      channel: 'webhook',
      tenantId: 'tenant-1',
      notificationEventId: 'evt-1',
      notificationDeliveryId: 'del-1',
      title: 'Ticket kasni',
      body: 'body',
      data: { eventType: 'kds.ticket_late' },
      url: 'https://tenant.example/hook',
      secret: 's3cr3t',
    });

    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [jobName, jobData] = queueAdd.mock.calls[0];
    expect(jobName).toBe('notification:webhook');
    expect(jobData).toMatchObject({
      type: 'notification:webhook',
      payload: {
        channel: 'webhook',
        tenant_id: 'tenant-1',
        template_id: 'evt-1',
        variables: {
          title: 'Ticket kasni',
          body: 'body',
          eventType: 'kds.ticket_late',
        },
        transport: {
          url: 'https://tenant.example/hook',
          secret: 's3cr3t',
          notificationDeliveryId: 'del-1',
        },
      },
    });

    // recipient_id must be an explicit null, not absent. This envelope is
    // JSON-serialised into Redis, where an `undefined` value simply vanishes —
    // and the consumer would then be unable to tell "no recipient by design"
    // from "the producer forgot to set it". toMatchObject above cannot catch
    // that, since a missing key matches an undefined expectation, so it is
    // asserted separately.
    expect(jobData.payload.recipient_id).toBeNull();
    expect('recipient_id' in jobData.payload).toBe(true);
    expect(JSON.parse(JSON.stringify(jobData.payload))).toHaveProperty('recipient_id', null);

    expect(jobData.payload.variables).toEqual({
      title: 'Ticket kasni',
      body: 'body',
      eventType: 'kds.ticket_late',
    });
  });
});
