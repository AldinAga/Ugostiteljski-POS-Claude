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
