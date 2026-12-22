import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it, expect, vi } from 'vitest';
import {
  dropIfStaleRepeat,
  isLockedError,
  registerSchedule,
  removeLegacyRepeatables,
  type ScheduleQueue,
  type ScheduleSpec,
} from './schedules.js';

interface Entry {
  key: string;
  /** Present only for schedulers: BullMQ writes the iteration count for them alone. */
  iterationCount?: number;
}

type FakeQueue = ScheduleQueue & {
  removed: string[];
  upserts: Array<{ id: string; repeat: unknown; template: unknown }>;
};

// A small double standing in for the Queue methods the module uses; the cast is the price of not
// constructing a real Queue (which opens a Redis connection). Both lists read the one entry
// array, as BullMQ does with its shared repeat set.
function fakeQueue(entries: Entry[]): FakeQueue {
  const removed: string[] = [];
  const upserts: Array<{ id: string; repeat: unknown; template: unknown }> = [];
  return {
    removed,
    upserts,
    getRepeatableJobs: vi.fn(async () => entries.map((e) => ({ key: e.key }))),
    getJobSchedulers: vi.fn(async () =>
      entries.map((e) => ({ key: e.key, iterationCount: e.iterationCount }))
    ),
    removeRepeatableByKey: vi.fn(async (key: string) => {
      removed.push(key);
      return true;
    }),
    removeJobScheduler: vi.fn(async () => true),
    getDelayed: vi.fn(async () => []),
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

// Real BullMQ 5 legacy forms: the concatenated key (name:id:endDate:tz:pattern, so a name that
// holds a colon adds more) and the md5 hash newer 5.x versions store instead.
const concatKey = 'crash-report:prune:crash-report-prune-daily:::0 3 * * *';
const hashKey = createHash('md5').update(concatKey).digest('hex');

describe('removeLegacyRepeatables', () => {
  it('removes legacy repeats of both key shapes and keeps schedulers, whatever their id looks like', async () => {
    const queue = fakeQueue([
      { key: concatKey },
      { key: hashKey },
      { key: 'crash-report-prune-daily', iterationCount: 4 },
      { key: 'a:b:c:d:e:f-id-with-colons', iterationCount: 0 },
    ]);

    const count = await removeLegacyRepeatables(queue);

    expect(count).toBe(2);
    expect(queue.removed).toEqual([concatKey, hashKey]);
  });

  it('does nothing when only schedulers are left (the second start)', async () => {
    const queue = fakeQueue([
      { key: 'crash-report-prune-daily', iterationCount: 1 },
      { key: 'owner-daily-summary', iterationCount: 0 },
    ]);

    expect(await removeLegacyRepeatables(queue)).toBe(0);
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it('lets a failed removal propagate instead of carrying on with a repeat BullMQ 6 cannot read', async () => {
    const queue = fakeQueue([{ key: concatKey }]);
    vi.mocked(queue.removeRepeatableByKey).mockRejectedValueOnce(new Error('redis down'));

    await expect(removeLegacyRepeatables(queue)).rejects.toThrow('redis down');
  });
});

describe('dropIfStaleRepeat', () => {
  const known = new Set(['crash-report-prune-daily']);

  function guardQueue(delayed: unknown[] = []) {
    return {
      removeJobScheduler: vi.fn(async () => true),
      removeRepeatableByKey: vi.fn(async () => true),
      getDelayed: vi.fn(async () => delayed),
    } as unknown as Parameters<typeof dropIfStaleRepeat>[0] & {
      removeJobScheduler: ReturnType<typeof vi.fn>;
      removeRepeatableByKey: ReturnType<typeof vi.fn>;
      getDelayed: ReturnType<typeof vi.fn>;
    };
  }

  // BullMQ throws on Job.remove() for the delayed job of a live md5 chain while its key is still in
  // the repeat set, and the job is a plain one once that entry is gone. This double does the same.
  function keyedDelayed(queue: ReturnType<typeof guardQueue>, key: string) {
    return {
      repeatJobKey: key,
      opts: {},
      remove: vi.fn(async () => {
        const chainRemoved = queue.removeRepeatableByKey.mock.calls.some(([k]) => k === key);
        if (!chainRemoved) {
          throw new Error('belongs to a job scheduler and cannot be removed directly');
        }
      }),
    };
  }

  it('removes the delayed job of a stale chain only AFTER removing the chain, and does remove it', async () => {
    // For a concat-form chain removeRepeatableByKey leaves its delayed job behind (measured on a
    // real Redis in legacy-guard.redis.test.ts), so the sweep must delete the job itself.
    const queue = guardQueue();
    const leftBehind = keyedDelayed(queue, concatKey);
    queue.getDelayed.mockResolvedValue([leftBehind]);

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: hashKey }, known)).toBe(true);

    expect(leftBehind.remove).toHaveBeenCalledTimes(1);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(concatKey);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(concatKey);
  });

  it('lets a job with no repeat key through without touching Redis', async () => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, {}, known)).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it('lets a job from a registered id through, even when another entry shares its job name', async () => {
    const queue = guardQueue();

    expect(
      await dropIfStaleRepeat(queue, { repeatJobKey: 'crash-report-prune-daily' }, known)
    ).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it.each([
    ['an md5 legacy key, which BullMQ turns into a scheduler on pick-up', hashKey],
    ['a concatenated legacy key', concatKey],
  ])('removes the chain both ways and refuses to run %s', async (_label, key) => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: key }, known)).toBe(true);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(key);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(key);
  });

  it('never deletes a free-form scheduler name it does not know: another deploy owns it', async () => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: 'billing-sweep' }, known)).toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it('removes the delayed jobs of stale chains, including an orphan with no key, and keeps ours', async () => {
    const remove = () => vi.fn(async () => undefined);
    const orphan = { repeatJobKey: '', opts: { repeat: { every: 1 } }, remove: remove() };
    const otherChainKey = 'b'.repeat(32);
    const ours = { repeatJobKey: 'crash-report-prune-daily', opts: {}, remove: remove() };
    const foreign = { repeatJobKey: 'billing-sweep', opts: {}, remove: remove() };
    const plain = { repeatJobKey: '', opts: {}, remove: remove() };
    const queue = guardQueue();
    // Throws on remove() until its chain is gone, like BullMQ's job of a live md5 chain.
    const staleKeyed = keyedDelayed(queue, otherChainKey);
    queue.getDelayed.mockResolvedValue([orphan, staleKeyed, ours, foreign, plain]);

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: hashKey }, known)).toBe(true);

    expect(orphan.remove).toHaveBeenCalled();
    expect(staleKeyed.remove).toHaveBeenCalledTimes(1);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(otherChainKey);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(otherChainKey);
    expect(ours.remove).not.toHaveBeenCalled();
    expect(foreign.remove).not.toHaveBeenCalled();
    expect(plain.remove).not.toHaveBeenCalled();
    expect(queue.removeJobScheduler).not.toHaveBeenCalledWith('crash-report-prune-daily');
    expect(queue.removeJobScheduler).not.toHaveBeenCalledWith('billing-sweep');
  });

  it('ignores an orphan another worker holds (locked) but surfaces any other failure', async () => {
    const locked = {
      repeatJobKey: '',
      opts: { repeat: {} },
      remove: vi.fn(async () => {
        throw new Error('Job is locked by another worker');
      }),
    };
    expect(await dropIfStaleRepeat(guardQueue([locked]), { repeatJobKey: hashKey }, known)).toBe(
      true
    );

    const broken = {
      repeatJobKey: '',
      opts: { repeat: {} },
      remove: vi.fn(async () => {
        throw new Error('redis down');
      }),
    };
    await expect(
      dropIfStaleRepeat(guardQueue([broken]), { repeatJobKey: hashKey }, known)
    ).rejects.toThrow('redis down');
  });

  it('treats a keyed stale job held by another worker as done, but surfaces an unrelated failure', async () => {
    const queue = guardQueue();
    const heldByOther = keyedDelayed(queue, concatKey);
    heldByOther.remove.mockRejectedValueOnce(
      new Error('Job x could not be removed because it is locked by another worker')
    );
    queue.getDelayed.mockResolvedValue([heldByOther]);

    expect(await dropIfStaleRepeat(queue, { repeatJobKey: hashKey }, known)).toBe(true);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(concatKey);

    const blocked = guardQueue();
    const unrelated = keyedDelayed(blocked, concatKey);
    unrelated.remove.mockRejectedValueOnce(new Error('connection blocked by firewall'));
    blocked.getDelayed.mockResolvedValue([unrelated]);

    await expect(dropIfStaleRepeat(blocked, { repeatJobKey: hashKey }, known)).rejects.toThrow(
      'blocked by firewall'
    );
  });

  it('refuses to run an orphan job that has repeat options but no key, and sweeps its chain', async () => {
    const queue = guardQueue();

    expect(await dropIfStaleRepeat(queue, { opts: { repeat: { every: 1 } } }, known)).toBe(true);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.getDelayed).toHaveBeenCalled();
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
    // The sweep treats this error as "another worker holds the orphan, try again later". It is a
    // string match because BullMQ gives no error class, so pin the wording BullMQ really throws.
    const source = readFileSync(
      createRequire(import.meta.url).resolve('bullmq/dist/cjs/classes/job.js'),
      'utf8'
    );
    const wording = 'could not be removed because it is locked by another worker';
    expect(source).toContain(wording);

    expect(isLockedError(new Error(`Job 7 ${wording}`))).toBe(true);
    expect(
      isLockedError(new Error('belongs to a job scheduler and cannot be removed directly'))
    ).toBe(false);
    expect(isLockedError(new Error('redis down'))).toBe(false);
    // Only the whole clause counts: these merely contain the letters "locked".
    expect(isLockedError(new Error('connection blocked by firewall'))).toBe(false);
    expect(isLockedError(new Error('account unlocked'))).toBe(false);
    expect(isLockedError('Job is LOCKED')).toBe(false);
    expect(isLockedError('Job is locked by another worker')).toBe(true);
  });
});

describe('registerSchedule', () => {
  it('clears legacy repeats first, then upserts the scheduler with the literal pattern', async () => {
    const queue = fakeQueue([{ key: concatKey }]);
    const order: string[] = [];
    vi.mocked(queue.removeRepeatableByKey).mockImplementation(async () => {
      order.push('remove');
      return true;
    });
    vi.mocked(queue.upsertJobScheduler).mockImplementation(async () => {
      order.push('upsert');
      return {} as never;
    });

    await registerSchedule(queue, spec);

    expect(order).toEqual(['remove', 'upsert']);
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'crash-report-prune-daily',
      { pattern: '0 3 * * *' },
      { name: 'crash-report:prune', data: { type: 'crash-report:prune' }, opts: spec.opts }
    );
  });

  it('removes an md5 chain a worker turned into a scheduler, keeps every other scheduler', async () => {
    const queue = fakeQueue([
      { key: hashKey, iterationCount: 3 },
      { key: 'parent-feed-poll', iterationCount: 1 },
      { key: 'a:b:c:d:e:f-id-with-colons', iterationCount: 0 },
    ]);

    await registerSchedule(queue, spec);

    expect(queue.removeRepeatableByKey).toHaveBeenCalledTimes(1);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(hashKey);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(hashKey);
    expect(queue.removeJobScheduler).toHaveBeenCalledTimes(1);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('does not touch its own scheduler on a second start', async () => {
    const queue = fakeQueue([{ key: spec.id, iterationCount: 2 }]);

    await registerSchedule(queue, spec);

    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it('does not upsert when the cleanup failed', async () => {
    const queue = fakeQueue([{ key: concatKey }]);
    vi.mocked(queue.removeRepeatableByKey).mockRejectedValueOnce(new Error('redis down'));

    await expect(registerSchedule(queue, spec)).rejects.toThrow('redis down');
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it('lets a failed upsert propagate, so startup crash-loops instead of running unscheduled', async () => {
    const queue = fakeQueue([]);
    vi.mocked(queue.upsertJobScheduler).mockRejectedValueOnce(new Error('redis down'));

    await expect(registerSchedule(queue, spec)).rejects.toThrow('redis down');
  });
});
