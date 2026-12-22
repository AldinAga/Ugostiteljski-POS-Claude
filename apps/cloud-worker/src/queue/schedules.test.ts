import { describe, it, expect, vi } from 'vitest';
import {
  registerSchedule,
  removeLegacyRepeatables,
  type ScheduleQueue,
  type ScheduleSpec,
} from './schedules.js';

function fakeQueue(existing: string[]): ScheduleQueue & {
  removed: string[];
  upserts: Array<{ id: string; repeat: unknown; template: unknown }>;
} {
  const removed: string[] = [];
  const upserts: Array<{ id: string; repeat: unknown; template: unknown }> = [];
  // A small double standing in for the Queue methods the module uses; the cast is the price of
  // not constructing a real Queue (which opens a Redis connection).
  return {
    removed,
    upserts,
    getRepeatableJobs: vi.fn(async () => existing.map((key) => ({ key }))),
    removeRepeatableByKey: vi.fn(async (key: string) => {
      removed.push(key);
      return true;
    }),
    upsertJobScheduler: vi.fn(async (id: string, repeat: unknown, template: unknown) => {
      upserts.push({ id, repeat, template });
      return {};
    }),
  } as unknown as ScheduleQueue & {
    removed: string[];
    upserts: Array<{ id: string; repeat: unknown; template: unknown }>;
  };
}

const spec: ScheduleSpec = {
  id: 'crash-report-prune-daily',
  pattern: '0 3 * * *',
  name: 'crash-report-prune',
  data: { type: 'crash-report-prune' },
  opts: { removeOnComplete: true, removeOnFail: 100 },
};

describe('removeLegacyRepeatables', () => {
  it('removes keys in the legacy name:id:endDate:tz:pattern shape and nothing else', async () => {
    const queue = fakeQueue([
      'crash-report-prune:crash-report-prune-daily::::0 3 * * *',
      'parent-feed-poll:parent-feed-poll:::: * * * * *',
      'crash-report-prune-daily', // a scheduler id: no colon, must stay
    ]);

    const count = await removeLegacyRepeatables(queue);

    expect(count).toBe(2);
    expect(queue.removed).toEqual([
      'crash-report-prune:crash-report-prune-daily::::0 3 * * *',
      'parent-feed-poll:parent-feed-poll:::: * * * * *',
    ]);
  });

  it('does nothing when only schedulers are left (the second start)', async () => {
    const queue = fakeQueue(['crash-report-prune-daily', 'owner-daily-summary']);

    expect(await removeLegacyRepeatables(queue)).toBe(0);
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });
});

describe('registerSchedule', () => {
  it('clears legacy repeats first, then upserts the scheduler with the literal pattern', async () => {
    const queue = fakeQueue(['crash-report-prune:crash-report-prune-daily::::0 3 * * *']);
    const order: string[] = [];
    vi.mocked(queue.removeRepeatableByKey).mockImplementation(async () => {
      order.push('remove');
      return true;
    });
    vi.mocked(queue.upsertJobScheduler).mockImplementation(async () => {
      order.push('upsert');
      return {};
    });

    await registerSchedule(queue, spec);

    expect(order).toEqual(['remove', 'upsert']);
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'crash-report-prune-daily',
      { pattern: '0 3 * * *' },
      { name: 'crash-report-prune', data: { type: 'crash-report-prune' }, opts: spec.opts }
    );
  });

  it('refuses an id with a colon, which the legacy cleanup could not tell from a repeat key', async () => {
    const queue = fakeQueue([]);

    await expect(registerSchedule(queue, { ...spec, id: 'a:b' })).rejects.toThrow(/colon/);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it('lets a failed registration propagate, so startup crash-loops instead of running unscheduled', async () => {
    const queue = fakeQueue([]);
    vi.mocked(queue.upsertJobScheduler).mockRejectedValueOnce(new Error('redis down'));

    await expect(registerSchedule(queue, spec)).rejects.toThrow('redis down');
  });
});
