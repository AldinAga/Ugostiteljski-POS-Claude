import * as schema from '../../database/schema';
import type { ParentLinkClient } from './parent-link.client';
import {
  ParentLicenceUnknownError,
  ParentRequestError,
  ParentUnavailableError,
} from './parent-link.errors';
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
  const licenceWrites: Array<Record<string, unknown>> = [];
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
        if (table === schema.tenantLicenceState) licenceWrites.push(values);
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
  // Rows the hourly sweep reads (select ... from licence_state inner join tenants where ...).
  const sweepRows: Array<{ tenantId: string; subscriptionId: string }> = [];
  const select = () => {
    let joined = false;
    const chain: any = {
      from: () => chain,
      innerJoin: () => {
        joined = true;
        return chain;
      },
      where: () => chain,
      limit: () => Promise.resolve([{ since: state.cursor }]),
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve(joined ? sweepRows : []).then(resolve),
    };
    return chain;
  };
  const db: any = {
    insert,
    select,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert }),
  };
  return { db, state, skipped, sweepRows, licenceWrites };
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

describe('ParentSyncService: the parent answers "I cannot tell" ({status:"error"})', () => {
  const VERDICT = { status: 'active' as const, modules: ['orders'], limits: {} };

  function buildUnknown() {
    const { db, state, skipped, sweepRows, licenceWrites } = makeDb();
    const parent = {
      // One page, then the feed is drained (an empty page ends the poll).
      changes: jest.fn(async (since: number) =>
        since >= 8
          ? { changes: [], nextSince: 8 }
          : {
              changes: [
                { seq: 7, clientId: 'c-1', subscriptionId: 's-1', kind: 'created' },
                { seq: 8, clientId: 'c-2', subscriptionId: 's-2', kind: 'updated' },
              ],
              nextSince: 8,
            }
      ),
      checkLicence: jest.fn(async (clientId: string) => {
        if (clientId === 'c-1') throw new ParentLicenceUnknownError('Centralni admin ne zna');
        return VERDICT;
      }),
    } as unknown as ParentLinkClient;
    const provisioning = {
      provision: jest.fn(async () => 'created'),
    } as unknown as TenantProvisioningService;
    return {
      service: new ParentSyncService(db, parent, provisioning),
      parent,
      state,
      skipped,
      sweepRows,
      licenceWrites,
    };
  }

  it('does not block the feed: later rows are processed and the stored licence is untouched', async () => {
    const { service, state, skipped, licenceWrites } = buildUnknown();
    const out = await service.syncFeed();
    // The restaurant of row 7 was provisioned (its licence row exists, status unknown); the
    // feed moves on to row 8 instead of retrying or stalling behind it.
    expect(out).toMatchObject({ configured: true, processed: 2 });
    expect(out.stuck).toBeUndefined();
    expect(skipped).toHaveLength(0);
    expect(state.cursor).toBe(8);
    // Only c-2's verdict was stored; nothing was written for c-1.
    expect(licenceWrites.map((w) => w.subscriptionId)).toEqual(['s-2']);
  });

  it('is counted as failed by the sweep, which carries on with the other restaurants', async () => {
    const { service, sweepRows, licenceWrites } = buildUnknown();
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' },
      { tenantId: 'c-3', subscriptionId: 's-3' }
    );
    const out = await service.refreshAllLicences();
    expect(out).toEqual({ configured: true, refreshed: 2, failed: 1 });
    expect(licenceWrites.map((w) => w.subscriptionId)).toEqual(['s-2', 's-3']);
  });

  it('a 403 about one restaurant is per-restaurant: counted, the restaurants behind it are still refreshed', async () => {
    const { service, sweepRows, parent, licenceWrites } = buildUnknown();
    (parent.checkLicence as jest.Mock).mockRejectedValueOnce(new ParentRequestError('no', 403));
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' }
    );
    expect(await service.refreshAllLicences()).toEqual({
      configured: true,
      refreshed: 1,
      failed: 1,
      lastStatus: 403,
    });
    expect(licenceWrites.map((w) => w.subscriptionId)).toEqual(['s-2']);
  });

  it.each(['suspended', 'expired'] as const)(
    'a %s verdict with an unparseable date is still applied, without the date',
    async (status) => {
      const { service, parent, licenceWrites } = buildUnknown();
      (parent.checkLicence as jest.Mock).mockResolvedValueOnce({
        status,
        modules: [],
        limits: {},
        currentPeriodEnd: 'garbage',
        graceUntil: 'garbage',
      });
      await service.refreshLicence('c-9', 's-9');
      expect(licenceWrites).toHaveLength(1);
      expect(licenceWrites[0]).toMatchObject({
        status,
        currentPeriodEnd: null,
        graceUntil: null,
      });
    }
  );

  it.each([401, 429])(
    'a sweep answered %i aborts as an outage instead of reporting failed=N',
    async (status) => {
      const { service, sweepRows, licenceWrites, parent } = buildUnknown();
      (parent.checkLicence as jest.Mock).mockRejectedValue(new ParentRequestError('nope', status));
      sweepRows.push(
        { tenantId: 'c-1', subscriptionId: 's-1' },
        { tenantId: 'c-2', subscriptionId: 's-2' }
      );
      await expect(service.refreshAllLicences()).rejects.toBeInstanceOf(ParentUnavailableError);
      expect(parent.checkLicence).toHaveBeenCalledTimes(1);
      expect(licenceWrites).toHaveLength(0);
    }
  );

  it('a sweep where every restaurant is refused (403) is an outage, not "200, N failed"', async () => {
    const { service, sweepRows, parent } = buildUnknown();
    (parent.checkLicence as jest.Mock).mockRejectedValue(new ParentRequestError('no', 403));
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' }
    );
    await expect(service.refreshAllLicences()).rejects.toBeInstanceOf(ParentUnavailableError);
    // Every restaurant was still asked: one refusal does not end the sweep, only the result does.
    expect(parent.checkLicence).toHaveBeenCalledTimes(2);
  });

  it('a 403 is logged at error level (alarm); a 404 only as a warning', async () => {
    const { service, sweepRows, parent } = buildUnknown();
    const err = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    (parent.checkLicence as jest.Mock)
      .mockRejectedValueOnce(new ParentRequestError('no', 403))
      .mockRejectedValueOnce(new ParentRequestError('nf', 404));
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' },
      { tenantId: 'c-3', subscriptionId: 's-3' }
    );
    const out = await service.refreshAllLicences();
    expect(out).toMatchObject({ refreshed: 1, failed: 2, lastStatus: 403 });
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('c-1'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('c-2'));
  });

  it('a 401 after restaurants were refreshed still aborts, and stops asking', async () => {
    const { service, sweepRows, parent, licenceWrites } = buildUnknown();
    (parent.checkLicence as jest.Mock)
      .mockResolvedValueOnce(VERDICT)
      .mockResolvedValueOnce(VERDICT)
      .mockRejectedValueOnce(new ParentRequestError('nope', 401));
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' },
      { tenantId: 'c-3', subscriptionId: 's-3' },
      { tenantId: 'c-4', subscriptionId: 's-4' }
    );
    await expect(service.refreshAllLicences()).rejects.toBeInstanceOf(ParentUnavailableError);
    expect(parent.checkLicence).toHaveBeenCalledTimes(3);
    expect(licenceWrites).toHaveLength(2);
  });

  it('a 429 is reported as rate limiting, not as a token problem', async () => {
    const { service, sweepRows, parent } = buildUnknown();
    (parent.checkLicence as jest.Mock).mockRejectedValue(new ParentRequestError('slow', 429));
    sweepRows.push({ tenantId: 'c-1', subscriptionId: 's-1' });
    const e: any = await service.refreshAllLicences().catch((x) => x);
    expect(e).toBeInstanceOf(ParentUnavailableError);
    expect(e.message).toContain('429');
    expect(e.message).not.toContain('servisni token');
  });

  it('an unparseable stored date is logged loudly, not silently dropped', async () => {
    const { service, parent } = buildUnknown();
    const err = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    (parent.checkLicence as jest.Mock).mockResolvedValueOnce({
      status: 'expired',
      modules: [],
      limits: {},
      currentPeriodEnd: 'garbage',
    });
    await service.refreshLicence('c-9', 's-9');
    expect(err).toHaveBeenCalledWith(expect.stringContaining('currentPeriodEnd'));
  });

  it('a 404 about one restaurant is per-restaurant: counted, sweep goes on', async () => {
    const { service, sweepRows, parent } = buildUnknown();
    (parent.checkLicence as jest.Mock).mockRejectedValueOnce(new ParentRequestError('nf', 404));
    sweepRows.push(
      { tenantId: 'c-1', subscriptionId: 's-1' },
      { tenantId: 'c-2', subscriptionId: 's-2' }
    );
    expect(await service.refreshAllLicences()).toEqual({
      configured: true,
      refreshed: 1,
      failed: 1,
    });
  });

  it('refreshLicence itself still throws and writes nothing', async () => {
    const { service, licenceWrites } = buildUnknown();
    await expect(service.refreshLicence('c-1', 's-1')).rejects.toBeInstanceOf(
      ParentLicenceUnknownError
    );
    expect(licenceWrites).toHaveLength(0);
  });
});
