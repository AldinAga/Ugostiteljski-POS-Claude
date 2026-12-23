import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it, expect, vi } from 'vitest';
import {
  dropIfStaleRepeat,
  isLockedError,
  registerSchedule,
  type ScheduleQueue,
  type ScheduleSpec,
} from './schedules.js';

type FakeQueue = ScheduleQueue & {
  upserts: Array<{ id: string; repeat: unknown; template: unknown }>;
};

// A small double standing in for the Queue methods the module uses; the cast is the price of not
// constructing a real Queue (which opens a Redis connection).
function fakeQueue(keys: string[], delayed: unknown[] = []): FakeQueue {
  const upserts: Array<{ id: string; repeat: unknown; template: unknown }> = [];
  return {
    upserts,
    getJobSchedulers: vi.fn(async () => keys.map((key) => ({ key, iterationCount: 1 }))),
    removeJobScheduler: vi.fn(async () => true),
    getDelayed: vi.fn(async () => delayed),
    upsertJobScheduler: vi.fn(async (id: string, repeat: unknown, template: unknown) => {
      upserts.push({ id, repeat, template });
      return {};
    }),
  } as unknown as FakeQueue;
}

const spec: ScheduleSpec = {
  id: 'crash-report-prune-daily',
  pattern: '0 3 * * *',
  name: 'crash-report:prune',
  data: { type: 'crash-report:prune' },
  opts: { removeOnComplete: true, removeOnFail: 100 },
};

// Legacy repeat keys BullMQ 5 wrote: the concatenated key (name:id:endDate:tz:pattern, so a name
// that holds a colon adds more) and the md5 hash newer 5.x versions store instead. BullMQ 5 turned
// the md5 form into a job scheduler named by the hash on pick-up; that one can still be in Redis.
const concatKey = 'crash-report:prune:crash-report-prune-daily:::0 3 * * *';
const hashKey = createHash('md5').update(concatKey).digest('hex');

describe('dropIfStaleRepeat', () => {
  const known = new Set(['crash-report-prune-daily']);

  function guardQueue(delayed: unknown[] = []) {
    return {
      removeJobScheduler: vi.fn(async () => true),
      getDelayed: vi.fn(async () => delayed),
    } as unknown as Parameters<typeof dropIfStaleRepeat>[0] & {
      removeJobScheduler: ReturnType<typeof vi.fn>;
      getDelayed: ReturnType<typeof vi.fn>;
    };
  }

  function keyedDelayed(key: string) {
    return { repeatJobKey: key, opts: {}, remove: vi.fn(async () => undefined) };
  }

  it('lets a job with no repeat key through without touching Redis', async () => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, {}, known)).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.getDelayed).not.toHaveBeenCalled();
  });

  it('lets a job from a registered id through, even when another entry shares its job name', async () => {
    const queue = guardQueue();

    expect(
      await dropIfStaleRepeat(queue, { repeatJobKey: 'crash-report-prune-daily' }, known)
    ).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it.each([
    ['an md5 legacy key, which BullMQ 5 turned into a scheduler on pick-up', hashKey],
    ['a concatenated legacy key', concatKey],
  ])('removes the chain and refuses to run %s', async (_label, key) => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: key }, known)).toBe(true);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(key);
  });

  it('never deletes a free-form scheduler name it does not know: another deploy owns it', async () => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: 'billing-sweep' }, known)).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it('removes the delayed jobs of stale chains AFTER their chain, and keeps ours', async () => {
    const staleKey = 'b'.repeat(32);
    const stale = keyedDelayed(staleKey);
    const ours = keyedDelayed('crash-report-prune-daily');
    const foreign = keyedDelayed('billing-sweep');
    const plain = { repeatJobKey: '', opts: {}, remove: vi.fn(async () => undefined) };
    const queue = guardQueue([stale, ours, foreign, plain]);
    const order: string[] = [];
    queue.removeJobScheduler.mockImplementation(async (key: string) => {
      order.push(`scheduler:${key}`);
      return true;
    });
    stale.remove.mockImplementation(async () => {
      order.push('job');
    });

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: hashKey }, known)).toBe(true);

    expect(order).toEqual([`scheduler:${hashKey}`, `scheduler:${staleKey}`, 'job']);
    expect(ours.remove).not.toHaveBeenCalled();
    expect(foreign.remove).not.toHaveBeenCalled();
    expect(plain.remove).not.toHaveBeenCalled();
  });

  it('treats a stale job held by another worker as done, but surfaces an unrelated failure', async () => {
    const held = keyedDelayed(concatKey);
    held.remove.mockRejectedValueOnce(
      new Error('Job x could not be removed because it is locked by another worker')
    );
    expect(await dropIfStaleRepeat(guardQueue([held]), { repeatJobKey: hashKey }, known)).toBe(
      true
    );

    const unrelated = keyedDelayed(concatKey);
    unrelated.remove.mockRejectedValueOnce(new Error('connection blocked by firewall'));
    await expect(
      dropIfStaleRepeat(guardQueue([unrelated]), { repeatJobKey: hashKey }, known)
    ).rejects.toThrow('blocked by firewall');
  });

  it('lets a failed removal propagate, so the caller can fail closed', async () => {
    const queue = guardQueue();
    queue.removeJobScheduler.mockRejectedValueOnce(new Error('redis down'));

    await expect(dropIfStaleRepeat(queue, { repeatJobKey: hashKey }, known)).rejects.toThrow(
      'redis down'
    );
  });
});

describe('isLockedError', () => {
  it('matches the wording of the installed BullMQ and nothing that is only similar', () => {
    // The sweep treats this error as "another worker holds the job, try again later". It is a
    // string match because BullMQ gives no error class, so pin the wording BullMQ really throws.
    const source = readFileSync(
      createRequire(import.meta.url).resolve('bullmq/dist/cjs/classes/job.js'),
      'utf8'
    );
    const wording = 'could not be removed because it is locked by another worker';
    expect(source).toContain(wording);

    expect(isLockedError(new Error(`Job 7 ${wording}`))).toBe(true);
    expect(isLockedError(new Error('redis down'))).toBe(false);
    // Only the whole clause counts: these merely contain the letters "locked".
    expect(isLockedError(new Error('connection blocked by firewall'))).toBe(false);
    expect(isLockedError(new Error('account unlocked'))).toBe(false);
    expect(isLockedError('Job is LOCKED')).toBe(false);
    expect(isLockedError('Job is locked by another worker')).toBe(true);
  });
});

describe('registerSchedule', () => {
  it('upserts the scheduler with the literal pattern', async () => {
    const queue = fakeQueue([]);

    await registerSchedule(queue, spec);

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'crash-report-prune-daily',
      { pattern: '0 3 * * *' },
      { name: 'crash-report:prune', data: { type: 'crash-report:prune' }, opts: spec.opts }
    );
  });

  it('removes an md5 chain BullMQ 5 turned into a scheduler, before the upsert, and keeps every other scheduler', async () => {
    const queue = fakeQueue([hashKey, 'parent-feed-poll', 'a:b:c:d:e:f-id-with-colons']);
    const order: string[] = [];
    vi.mocked(queue.removeJobScheduler).mockImplementation(async (key: string) => {
      order.push(`remove:${key}`);
      return true;
    });
    vi.mocked(queue.upsertJobScheduler).mockImplementation(async () => {
      order.push('upsert');
      return {} as never;
    });

    await registerSchedule(queue, spec);

    expect(order).toEqual([`remove:${hashKey}`, 'upsert']);
  });

  it('does not touch its own scheduler on a second start', async () => {
    const queue = fakeQueue([spec.id]);

    await registerSchedule(queue, spec);

    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('does not upsert when the cleanup failed', async () => {
    const queue = fakeQueue([hashKey]);
    vi.mocked(queue.removeJobScheduler).mockRejectedValueOnce(new Error('redis down'));

    await expect(registerSchedule(queue, spec)).rejects.toThrow('redis down');
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it('lets a failed upsert propagate, so startup crash-loops instead of running unscheduled', async () => {
    const queue = fakeQueue([]);
    vi.mocked(queue.upsertJobScheduler).mockRejectedValueOnce(new Error('redis down'));

    await expect(registerSchedule(queue, spec)).rejects.toThrow('redis down');
  });
});
