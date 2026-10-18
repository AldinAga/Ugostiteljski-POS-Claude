import * as schema from '../../database/schema';
import type { ParentLinkClient } from './parent-link.client';
import { ParentRequestError, ParentUnavailableError } from './parent-link.errors';
import { MAX_STUCK_ATTEMPTS, ParentSyncService } from './parent-sync.service';
import type { TenantProvisioningService } from './tenant-provisioning.service';

/**
 * A recording stand-in for the Drizzle chains ParentSyncService uses on the feed path. It only
 * has to model the one statement the skip budget hangs on (the attempts counter), so it does:
 * the counter resets when the stuck row changes, exactly like the SQL `case when` it replaces.
 */
function makeDb() {
  const state = { cursor: 0, stuckSeq: null as number | null, attempts: 0 };
  const skipped: Array<Record<string, unknown>> = [];
  const insert = (table: unknown) => {
    let values: any;
    const builder: any = {
      values(v: any) {
        values = v;
        return builder;
      },
      onConflictDoNothing() {
        if (table === schema.parentFeedSkipped) skipped.push(values);
        return builder;
      },
      onConflictDoUpdate() {
        if (table === schema.parentFeedCursor && values.stuckSeq === undefined) {
          // advanceCursor: monotone, clears the stuck marker.
          state.cursor = Math.max(state.cursor, values.since);
          state.stuckSeq = null;
          state.attempts = 0;
        }
        return builder;
      },
      returning() {
        // recordPermanentFailure: one statement counts the attempt.
        state.attempts = state.stuckSeq === values.stuckSeq ? state.attempts + 1 : 1;
        state.stuckSeq = values.stuckSeq;
        return Promise.resolve([{ attempts: state.attempts }]);
      },
      then(resolve: (v: unknown) => unknown) {
        return Promise.resolve(undefined).then(resolve);
      },
    };
    return builder;
  };
  const select = () => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([{ since: state.cursor }]),
    };
    return chain;
  };
  const db: any = {
    insert,
    select,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert }),
  };
  return { db, state, skipped };
}

const ROW = {
  seq: 7,
  clientId: 'c-1',
  subscriptionId: 's-1',
  kind: 'created',
} as const;

function build(provisionError: unknown) {
  const { db, state, skipped } = makeDb();
  const parent = {
    changes: jest.fn(async () => ({ changes: [ROW], nextSince: 7 })),
  } as unknown as ParentLinkClient;
  const provisioning = {
    provision: jest.fn(async () => {
      throw provisionError;
    }),
  } as unknown as TenantProvisioningService;
  const service = new ParentSyncService(db, parent, provisioning);
  return { service, state, skipped };
}

async function pollTimes(service: ParentSyncService, n: number) {
  const out = [];
  for (let i = 0; i < n; i++) {
    try {
      out.push(await service.syncFeed());
    } catch (e) {
      out.push(e);
    }
  }
  return out;
}

describe('ParentSyncService feed: permanent versus transient failures', () => {
  it('skips a row the parent refuses with 422, on the 5th attempt', async () => {
    const { service, skipped, state } = build(new ParentRequestError('invalid', 422));
    const out: any[] = await pollTimes(service, MAX_STUCK_ATTEMPTS);
    expect(out[MAX_STUCK_ATTEMPTS - 2].stuck).toMatchObject({ seq: 7, attempts: 4 });
    expect(out[MAX_STUCK_ATTEMPTS - 1].skipped).toBe(1);
    expect(skipped).toHaveLength(1);
    expect(state.cursor).toBe(7);
  });

  it.each([400, 404, 409])('treats %i as permanent too', async (status) => {
    const { service, skipped } = build(new ParentRequestError('nope', status));
    await pollTimes(service, MAX_STUCK_ATTEMPTS);
    expect(skipped).toHaveLength(1);
  });

  it.each([429, 401, 403])('never skips a row because the parent answered %i', async (status) => {
    const { service, skipped, state } = build(new ParentRequestError('busy', status));
    const out = await pollTimes(service, MAX_STUCK_ATTEMPTS + 3);
    // Every poll fails loudly (so the job is retried) and none of them is counted or skipped.
    expect(out.every((o) => o instanceof Error)).toBe(true);
    expect(skipped).toHaveLength(0);
    expect(state.attempts).toBe(0);
    expect(state.cursor).toBe(0);
  });

  it('never skips a row after a deadlock (SQLSTATE 40P01)', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const { service, skipped, state } = build(deadlock);
    const out = await pollTimes(service, MAX_STUCK_ATTEMPTS + 3);
    expect(out.every((o) => o instanceof Error)).toBe(true);
    expect(skipped).toHaveLength(0);
    expect(state.attempts).toBe(0);
  });

  it('skips after a constraint violation (SQLSTATE class 23, also when wrapped in cause)', async () => {
    const violation = new Error('failed query', {
      cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
    });
    const { service, skipped } = build(violation);
    await pollTimes(service, MAX_STUCK_ATTEMPTS);
    expect(skipped).toHaveLength(1);
  });

  it('skips after a data exception (SQLSTATE class 22)', async () => {
    const bad = Object.assign(new Error('invalid text representation'), { code: '22P02' });
    const { service, skipped } = build(bad);
    await pollTimes(service, MAX_STUCK_ATTEMPTS);
    expect(skipped).toHaveLength(1);
  });

  it('keeps ParentUnavailableError transient', async () => {
    const { service, skipped } = build(new ParentUnavailableError('down'));
    const out = await pollTimes(service, MAX_STUCK_ATTEMPTS + 1);
    expect(out.every((o) => o instanceof ParentUnavailableError)).toBe(true);
    expect(skipped).toHaveLength(0);
  });
});
