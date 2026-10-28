import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DevicePairingService } from './device-pairing.js';
import { PairingRequestStore } from './pairing-requests.js';
import {
  PairingRequestRelay,
  type TerminalDecision,
  type TerminalRequestClient,
} from './pairing-request-relay.js';
import { HttpTerminalClaimClient, type TerminalClaim } from './cloud-terminal-claim.js';
import type { Config } from '../config/index.js';

/**
 * The relay carries a new screen's request up to the cloud and the owner's decision back down.
 * What it must never do: acknowledge a decision it did not store, store one terminal twice, or
 * call the cloud while nobody is waiting.
 */

function makeConfig(): Config {
  return {
    SITE_ID: 'site-test',
    TENANT_ID: 'tenant-a',
    LOCATION_ID: 'loc-a',
    dataDir: '.',
  } as unknown as Config;
}

function makeLogger() {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(JSON.stringify(args));
  };
  return {
    lines,
    logger: { info: record, warn: record, error: record, debug: record } as any,
  };
}

/** A scripted cloud: every method is a spy, decisions come from a mutable list. */
function makeClient() {
  let decisions: TerminalDecision[] = [];
  const acknowledged: string[][] = [];
  const unapplied: Array<Array<{ localRequestId: string; reason: 'not_applied' | 'lost' }>> = [];
  const client = {
    submit: vi.fn(async (requests: Array<{ localRequestId: string }>) => ({
      accepted: requests.map((r) => r.localRequestId),
    })),
    decisions: vi.fn(async () => decisions),
    acknowledge: vi.fn(async (ids: string[]) => {
      acknowledged.push(ids);
    }),
    withdraw: vi.fn(
      async (
        _localRequestId: string
      ): Promise<{ kind: 'withdrawn' } | { kind: 'already_approved' }> => ({ kind: 'withdrawn' })
    ),
    reportUnapplied: vi.fn(
      async (reports: Array<{ localRequestId: string; reason: 'not_applied' | 'lost' }>) => {
        unapplied.push(reports);
        // Like the cloud: a decision recorded as not applied is no longer reported.
        const ids = new Set(reports.map((r) => r.localRequestId));
        decisions = decisions.filter((d) => !ids.has(d.localRequestId));
        return { unapplied: reports.map((r) => r.localRequestId) };
      }
    ),
  };
  return {
    client: client as typeof client & TerminalRequestClient,
    setDecisions: (d: TerminalDecision[]) => {
      decisions = d;
    },
    acknowledged,
    unapplied,
  };
}

const claimFor = (deviceId: string, overrides: Partial<TerminalClaim> = {}): TerminalClaim => ({
  deviceId,
  tenantId: 'tenant-a',
  locationId: 'loc-a',
  deviceType: 'pos',
  name: 'Kasa šank',
  locatorToken: 'locator-token-secret-value',
  kitchenStationId: null,
  ...overrides,
});

describe('PairingRequestRelay', () => {
  let db: Database.Database;
  let clock: number;
  let store: PairingRequestStore;
  let pairing: DevicePairingService;
  let log: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    clock = Date.parse('2026-10-28T10:00:00.000Z');
    store = new PairingRequestStore(db, () => clock);
    log = makeLogger();
    pairing = new DevicePairingService(makeConfig(), db, log.logger);
  });

  afterEach(() => {
    pairing.stop();
    db.close();
  });

  const request = () => {
    const out = store.create({ deviceType: 'pos', clientIp: '192.168.1.20' });
    if ('error' in out) throw new Error(`unexpected ${out.error}`);
    return out;
  };
  const requestRow = (id: string) =>
    db.prepare('SELECT * FROM pairing_request WHERE id = ?').get(id) as Record<string, unknown>;
  const deviceRows = () =>
    db.prepare(`SELECT * FROM device WHERE origin = 'cloud'`).all() as Array<
      Record<string, unknown>
    >;
  const relayWith = (client: TerminalRequestClient) =>
    new PairingRequestRelay({ store, pairing, client, logger: log.logger });

  it('makes no cloud call at all when nothing is pending', async () => {
    const cloud = makeClient();
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(cloud.client.submit).not.toHaveBeenCalled();
    expect(cloud.client.decisions).not.toHaveBeenCalled();
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
  });

  it('relays a new request once and marks it relayed', async () => {
    const cloud = makeClient();
    const relay = relayWith(cloud.client);
    const r = request();
    await relay.tick();
    expect(cloud.client.submit).toHaveBeenCalledTimes(1);
    expect(cloud.client.submit.mock.calls[0][0]).toEqual([
      {
        localRequestId: r.id,
        deviceType: 'pos',
        suggestedName: r.suggestedName,
        verificationCode: r.verificationCode,
        expiresAt: r.expiresAt,
      },
    ]);
    // The device's poll secret never leaves the gateway.
    expect(JSON.stringify(cloud.client.submit.mock.calls)).not.toContain(r.secret);
    expect(requestRow(r.id).relayed_at).not.toBeNull();

    await relay.tick();
    // Still pending, so the relay keeps polling decisions, but does not re-send the request.
    expect(cloud.client.submit).toHaveBeenCalledTimes(1);
    expect(cloud.client.decisions).toHaveBeenCalledTimes(2);
  });

  it('keeps a request the cloud did not accept unrelayed, and sends it again next tick', async () => {
    const cloud = makeClient();
    const a = request();
    const b = request();
    cloud.client.submit.mockResolvedValueOnce({ accepted: [a.id] });
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(requestRow(a.id).relayed_at).not.toBeNull();
    expect(requestRow(b.id).relayed_at).toBeNull();

    await relay.tick();
    expect(cloud.client.submit).toHaveBeenCalledTimes(2);
    expect(cloud.client.submit.mock.calls[1][0].map((x) => x.localRequestId)).toEqual([b.id]);
    expect(requestRow(b.id).relayed_at).not.toBeNull();
  });

  it('an approved decision creates one local device row and the request becomes approved', async () => {
    const cloud = makeClient();
    const r = request();
    const cloudId = '11111111-1111-4111-8111-111111111111';
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);
    const relay = relayWith(cloud.client);
    await relay.tick();

    const rows = deviceRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(cloudId);
    expect(rows[0].name).toBe('Kasa šank');
    expect(requestRow(r.id).status).toBe('approved');
    expect(requestRow(r.id).terminal_device_id).toBe(cloudId);
    expect(cloud.acknowledged).toEqual([[r.id]]);

    // The device route collects exactly the redeem-shaped body, once.
    const outcome = store.takeOutcome(r.id);
    expect(outcome?.device.id).toBe(cloudId);
    expect(outcome?.locatorToken).toBe('locator-token-secret-value');
    expect(typeof outcome?.credential).toBe('string');
    expect(store.takeOutcome(r.id)).toBeNull();

    // Neither the locator nor the minted credential is ever logged.
    expect(log.lines.join('\n')).not.toContain('locator-token-secret-value');
    expect(log.lines.join('\n')).not.toContain(outcome!.credential);
  });

  it('acknowledges only after the local row is stored', async () => {
    const cloud = makeClient();
    const r = request();
    const cloudId = '11111111-1111-4111-8111-111111111112';
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);
    let rowsAtAck = -1;
    let statusAtAck: unknown = null;
    cloud.client.acknowledge.mockImplementationOnce(async () => {
      rowsAtAck = deviceRows().length;
      statusAtAck = requestRow(r.id).status;
    });
    await relayWith(cloud.client).tick();
    expect(rowsAtAck).toBe(1);
    expect(statusAtAck).toBe('approved');
  });

  it('the same decision delivered twice creates no second row and is acknowledged once', async () => {
    const cloud = makeClient();
    const r = request();
    const cloudId = '11111111-1111-4111-8111-111111111113';
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);
    // The cloud is lost right after the decision was fetched: the acknowledge fails.
    cloud.client.acknowledge.mockRejectedValueOnce(new Error('network down'));
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(deviceRows()).toHaveLength(1);
    expect(cloud.acknowledged).toEqual([]);
    const firstOutcome = store.takeOutcome(r.id);
    expect(firstOutcome).not.toBeNull();

    // Next poll: the request is no longer pending, but its acknowledgement still is, so the relay
    // polls again, sees the same decision and acknowledges it without storing anything.
    await relay.tick();
    expect(deviceRows()).toHaveLength(1);
    expect(cloud.acknowledged).toEqual([[r.id]]);
    // The credential the device already holds is not replaced by a second one.
    expect(store.takeOutcome(r.id)).toBeNull();
    expect(deviceRows()[0].credential_hash).toBeDefined();

    // Once acknowledged, nothing is pending: no further cloud call.
    cloud.client.decisions.mockClear();
    await relay.tick();
    expect(cloud.client.decisions).not.toHaveBeenCalled();
  });

  it('a claim for another location is not acknowledged, stores nothing, is reported as not applied and logged once', async () => {
    const cloud = makeClient();
    const r = request();
    const keepsPolling = request();
    const cloudId = '22222222-2222-4222-8222-222222222222';
    const decision: TerminalDecision = {
      localRequestId: r.id,
      status: 'approved',
      claim: claimFor(cloudId, { locationId: 'loc-b' }),
    };
    cloud.setDecisions([decision]);
    // The cloud's answer to the report is lost: the decision is still reported on the next poll.
    cloud.client.reportUnapplied.mockRejectedValueOnce(new Error('network down'));
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(deviceRows()).toHaveLength(0);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    // The device is told to ask again instead of waiting out an approval that cannot come.
    expect(requestRow(r.id).status).toBe('expired');
    expect(requestRow(keepsPolling.id).status).toBe('pending');
    expect(store.listUnappliedOwed()).toEqual([{ localRequestId: r.id, reason: 'not_applied' }]);

    await relay.tick();
    await relay.tick();
    expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
    expect(store.listUnappliedOwed()).toEqual([]);

    // The mismatch (and its cloud device id) is logged once, not on every 2 s poll.
    const mismatch = log.lines.filter((l) => l.includes('another tenant or location'));
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]).toContain(cloudId);
    expect(log.lines.join('\n')).not.toContain('locator-token-secret-value');
  });

  it('an approved decision without a claim is reported as not applied, never acknowledged, logged once', async () => {
    const cloud = makeClient();
    const r = request();
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved' }]);
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(deviceRows()).toHaveLength(0);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
    expect(requestRow(r.id).status).toBe('expired');
    expect(
      log.lines.filter((l) => l.includes(r.id) && l.includes('without the terminal'))
    ).toHaveLength(1);

    // The cloud no longer reports it; nothing is pending or owed, so the relay goes idle.
    cloud.setDecisions([]);
    cloud.client.decisions.mockClear();
    await relay.tick();
    expect(cloud.client.decisions).not.toHaveBeenCalled();
  });

  it('a rejected decision marks the request rejected and is acknowledged', async () => {
    const cloud = makeClient();
    const r = request();
    cloud.setDecisions([{ localRequestId: r.id, status: 'rejected' }]);
    await relayWith(cloud.client).tick();
    expect(requestRow(r.id).status).toBe('rejected');
    expect(deviceRows()).toHaveLength(0);
    expect(cloud.acknowledged).toEqual([[r.id]]);
  });

  it('an approval that arrives after the local request expired stores nothing, is not acknowledged and is reported', async () => {
    const cloud = makeClient();
    const late = request();
    clock += 10 * 60 * 1000 + 1;
    const waiting = request(); // keeps the relay polling
    const cloudId = '33333333-3333-4333-8333-333333333333';
    cloud.setDecisions([{ localRequestId: late.id, status: 'approved', claim: claimFor(cloudId) }]);
    await relayWith(cloud.client).tick();
    expect(requestRow(late.id).status).toBe('expired');
    expect(requestRow(waiting.id).status).toBe('pending');
    expect(deviceRows()).toHaveLength(0);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    expect(cloud.unapplied).toEqual([[{ localRequestId: late.id, reason: 'not_applied' }]]);
    expect(log.lines.some((l) => l.includes(cloudId))).toBe(true);
  });

  it('an approval for a request this gateway has no row for at all is reported as not applied', async () => {
    const cloud = makeClient();
    const waiting = request(); // keeps the relay polling
    const unknown = '99999999-9999-4999-8999-999999999999';
    const cloudId = '66666666-6666-4666-8666-666666666666';
    cloud.setDecisions([{ localRequestId: unknown, status: 'approved', claim: claimFor(cloudId) }]);
    await relayWith(cloud.client).tick();
    expect(deviceRows()).toHaveLength(0);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    expect(cloud.unapplied).toEqual([[{ localRequestId: unknown, reason: 'not_applied' }]]);
    expect(requestRow(waiting.id).status).toBe('pending');
  });

  it('a could-not-apply report is owed while the cloud is unreachable: no idling, across a restart, until it lands', async () => {
    const cloud = makeClient();
    const r = request();
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved' }]);
    cloud.client.reportUnapplied.mockRejectedValue(new Error('ECONNREFUSED'));
    const relay = relayWith(cloud.client);
    await relay.tick();
    // Nothing is pending any more (the request ended), yet the report is still owed.
    expect(store.listPending()).toEqual([]);
    expect(store.listUnappliedOwed()).toHaveLength(1);
    expect(relay.cloudReachable).toBe(false);

    cloud.client.decisions.mockClear();
    await relay.tick();
    await relay.tick();
    expect(cloud.client.reportUnapplied).toHaveBeenCalledTimes(3);
    // While the report is owed the decisions are not fetched: the cloud would only repeat it.
    expect(cloud.client.decisions).not.toHaveBeenCalled();

    // A restart: a fresh relay over the same database still owes it, and delivers it.
    cloud.client.reportUnapplied.mockReset();
    cloud.client.reportUnapplied.mockImplementation(async (reports) => {
      cloud.unapplied.push(reports);
      return { unapplied: reports.map((x) => x.localRequestId) };
    });
    cloud.setDecisions([]);
    const restarted = relayWith(cloud.client);
    await restarted.tick();
    expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
    expect(store.listUnappliedOwed()).toEqual([]);

    // Settled: the relay is idle again.
    cloud.client.decisions.mockClear();
    cloud.client.reportUnapplied.mockClear();
    await restarted.tick();
    expect(cloud.client.decisions).not.toHaveBeenCalled();
    expect(cloud.client.reportUnapplied).not.toHaveBeenCalled();
  });

  it('an approval whose request expires during the cloud calls stores nothing, is not acknowledged and is reported', async () => {
    const cloud = makeClient();
    const r = request();
    const cloudId = '44444444-4444-4444-8444-444444444444';
    cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);
    // expireOld already ran at the top of the tick; the expiry passes while the cloud answers.
    cloud.client.decisions.mockImplementationOnce(async () => {
      clock += 10 * 60 * 1000 + 1;
      return [{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }];
    });
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(deviceRows()).toHaveLength(0);
    expect(requestRow(r.id).status).not.toBe('approved');
    expect(requestRow(r.id).terminal_device_id).toBeNull();
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    expect(store.takeOutcome(r.id)).toBeNull();
    expect(log.lines.some((l) => l.includes('Terminal paired through the cloud'))).toBe(false);
    expect(log.lines.some((l) => l.includes('terminal stored'))).toBe(false);
    expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
    expect(relay.cloudReachable).toBe(true);
  });

  it('a local failure applying one decision skips it but still applies and acknowledges the others', async () => {
    const cloud = makeClient();
    const failing = request();
    const ok = request();
    const cloudId = '55555555-5555-4555-8555-555555555555';
    cloud.setDecisions([
      { localRequestId: failing.id, status: 'rejected' },
      { localRequestId: ok.id, status: 'approved', claim: claimFor(cloudId) },
    ]);
    vi.spyOn(store, 'markRejected').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(requestRow(failing.id).status).toBe('pending');
    expect(requestRow(ok.id).status).toBe('approved');
    expect(cloud.acknowledged).toEqual([[ok.id]]);
    expect(relay.cloudReachable).toBe(true);
    expect(log.lines.some((l) => l.includes('could not reach the cloud'))).toBe(false);
    expect(log.lines.some((l) => l.includes(failing.id))).toBe(true);
  });

  it('cloud unreachable leaves requests pending and unrelayed, and flips cloudReachable', async () => {
    const cloud = makeClient();
    const r = request();
    const relay = relayWith(cloud.client);
    expect(relay.cloudReachable).toBe(true);

    cloud.client.submit.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await relay.tick();
    expect(relay.cloudReachable).toBe(false);
    expect(requestRow(r.id).status).toBe('pending');
    expect(requestRow(r.id).relayed_at).toBeNull();
    expect(deviceRows()).toHaveLength(0);

    await relay.tick();
    expect(relay.cloudReachable).toBe(true);
    expect(requestRow(r.id).relayed_at).not.toBeNull();
  });

  describe('a request a till approved while the cloud was unreachable', () => {
    const LOCAL_ID = '33333333-3333-4333-8333-333333333333';
    /** What the till's approve-local route does (api/routes.ts). */
    const approveOnTill = (id: string, deviceId = LOCAL_ID) =>
      store.approveLocally(id, deviceId, () => ({
        ok: true as const,
        ...pairing.mintLocalTerminal({ deviceId, deviceType: 'pos', name: 'Kasa 9' }),
      }));
    const cloudCalls = (cloud: ReturnType<typeof makeClient>) =>
      cloud.client.submit.mock.calls.length +
      cloud.client.decisions.mock.calls.length +
      cloud.client.acknowledge.mock.calls.length +
      cloud.client.withdraw.mock.calls.length +
      cloud.client.reportUnapplied.mock.calls.length;
    const ALSO_APPROVED = 'also approved in the cloud';

    it('is withdrawn from the cloud once, even with nothing else pending, then the relay is idle', async () => {
      const cloud = makeClient();
      const r = request();
      const relay = relayWith(cloud.client);
      await relay.tick(); // relayed: the cloud now holds it
      expect(approveOnTill(r.id).kind).toBe('stored');
      expect(store.listWithdrawOwed()).toEqual([r.id]);

      await relay.tick();
      expect(cloud.client.withdraw).toHaveBeenCalledTimes(1);
      expect(cloud.client.withdraw).toHaveBeenCalledWith(r.id);
      expect(store.listWithdrawOwed()).toEqual([]);

      const before = cloudCalls(cloud);
      await relay.tick();
      expect(cloudCalls(cloud)).toBe(before);
    });

    it('keeps owing the withdraw while the cloud is unreachable, across a restart, until it lands', async () => {
      const cloud = makeClient();
      const r = request();
      await relayWith(cloud.client).tick();
      approveOnTill(r.id);

      const relay = relayWith(cloud.client);
      cloud.client.withdraw
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await relay.tick();
      expect(relay.cloudReachable).toBe(false);
      await relay.tick();
      expect(relay.cloudReachable).toBe(false);
      expect(cloud.client.withdraw).toHaveBeenCalledTimes(2);
      expect(store.listWithdrawOwed()).toEqual([r.id]);

      // A restart: a fresh relay over the same database still owes it.
      const restarted = relayWith(cloud.client);
      await restarted.tick();
      expect(cloud.client.withdraw).toHaveBeenLastCalledWith(r.id);
      expect(store.listWithdrawOwed()).toEqual([]);
      expect(restarted.cloudReachable).toBe(true);
    });

    it('owes no withdraw when the cloud never held it', async () => {
      const cloud = makeClient();
      const r = request();
      approveOnTill(r.id); // before any tick: never relayed
      expect(store.listWithdrawOwed()).toEqual([]);

      await relayWith(cloud.client).tick();
      expect(cloudCalls(cloud)).toBe(0);
    });

    it('owes it when the submit carrying the request lands after the till approved it', async () => {
      const cloud = makeClient();
      const r = request();
      cloud.client.submit.mockImplementationOnce(async (requests) => {
        approveOnTill(r.id); // the till approves while the submit is in flight
        return { accepted: requests.map((q) => q.localRequestId) };
      });
      const relay = relayWith(cloud.client);
      await relay.tick();
      expect(store.listWithdrawOwed()).toEqual([r.id]);

      await relay.tick();
      expect(cloud.client.withdraw).toHaveBeenCalledWith(r.id);
      expect(store.listWithdrawOwed()).toEqual([]);
    });

    it('the owner approved it in the cloud too: logged with the cloud device, reported as not applied, nothing stored, not retried', async () => {
      const cloud = makeClient();
      const r = request();
      const relay = relayWith(cloud.client);
      await relay.tick();
      approveOnTill(r.id);
      // The owner approved the cloud copy before the withdraw reached it.
      const cloudId = '44444444-4444-4444-8444-444444444444';
      cloud.client.withdraw.mockResolvedValue({ kind: 'already_approved' });
      cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);

      await relay.tick();

      // The withdraw's conflict is logged as the case, naming the request.
      const lines = log.lines.filter((l) => l.includes(ALSO_APPROVED));
      expect(lines.some((l) => l.includes(r.id) && l.includes('revoked'))).toBe(true);
      // The approval, fetched in the same tick, names the cloud device and is reported as not
      // applied (never acknowledged as if stored), so the cloud revokes it and stops reporting it.
      expect(lines.some((l) => l.includes(cloudId) && l.includes(r.id))).toBe(true);
      expect(cloud.acknowledged).toEqual([]);
      expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
      // The till's approval stands.
      expect(requestRow(r.id).status).toBe('approved');
      expect(deviceRows()).toHaveLength(0);
      expect(requestRow(r.id).terminal_device_id).toBe(LOCAL_ID);
      expect(log.lines.join('\n')).not.toContain('locator-token-secret-value');
      expect(store.listWithdrawOwed()).toEqual([]);

      cloud.setDecisions([]);
      const before = cloudCalls(cloud);
      await relay.tick();
      expect(cloudCalls(cloud)).toBe(before);
      expect(cloud.client.withdraw).toHaveBeenCalledTimes(1);
    });

    it('a cloud approval of a request the till approved is reported as not applied even when no withdraw is owed', async () => {
      const cloud = makeClient();
      const r = request();
      const relay = relayWith(cloud.client);
      await relay.tick();
      approveOnTill(r.id);
      store.settleWithdraw(r.id); // e.g. a withdraw that answered 404 earlier
      const other = request(); // something pending keeps the relay polling
      const cloudId = '55555555-5555-4555-8555-555555555555';
      cloud.setDecisions([{ localRequestId: r.id, status: 'approved', claim: claimFor(cloudId) }]);

      await relay.tick();

      expect(cloud.acknowledged).toEqual([]);
      expect(cloud.unapplied).toEqual([[{ localRequestId: r.id, reason: 'not_applied' }]]);
      expect(deviceRows()).toHaveLength(0);
      expect(log.lines.some((l) => l.includes(ALSO_APPROVED) && l.includes(cloudId))).toBe(true);
      expect(requestRow(other.id).status).toBe('pending');
    });
  });

  it('a failed decisions poll also counts as unreachable and changes nothing', async () => {
    const cloud = makeClient();
    const r = request();
    const relay = relayWith(cloud.client);
    await relay.tick();
    expect(relay.cloudReachable).toBe(true);
    cloud.client.decisions.mockRejectedValueOnce(new Error('timeout'));
    await relay.tick();
    expect(relay.cloudReachable).toBe(false);
    expect(requestRow(r.id).status).toBe('pending');
    await relay.tick();
    expect(relay.cloudReachable).toBe(true);
  });
});

describe('HttpTerminalClaimClient terminal-request methods', () => {
  const okJson = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const make = (fetchImpl: typeof fetch) =>
    new HttpTerminalClaimClient({
      baseUrl: 'https://cloud.test/api/v1/',
      deviceId: 'gw-1',
      deviceCredential: 'gw-secret',
      fetchImpl,
    });

  it('sends the gateway identity headers and the requests on submit', async () => {
    const fetchImpl = vi.fn(async () => okJson({ accepted: ['a'] }));
    const out = await make(fetchImpl as never).submit([
      {
        localRequestId: 'a',
        deviceType: 'pos',
        suggestedName: 'Kasa 1',
        verificationCode: '123456',
        expiresAt: '2026-10-28T10:10:00.000Z',
      },
    ]);
    expect(out).toEqual({ accepted: ['a'] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/devices/terminal-requests');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-device-id']).toBe('gw-1');
    expect((init.headers as Record<string, string>)['x-device-credential']).toBe('gw-secret');
    expect(init.signal).toBeDefined();
    expect(JSON.parse(String(init.body)).requests[0].localRequestId).toBe('a');
  });

  it('reads decisions, dropping an unreadable claim to a claim-less approval', async () => {
    const fetchImpl = vi.fn(async () =>
      okJson([
        { localRequestId: 'a', status: 'rejected' },
        { localRequestId: 'b', status: 'approved', claim: { deviceId: '' } },
        {
          localRequestId: 'c',
          status: 'approved',
          claim: claimFor('d1'),
        },
        { localRequestId: 'x', status: 'weird' },
      ])
    );
    const out = await make(fetchImpl as never).decisions();
    expect(out).toEqual([
      { localRequestId: 'a', status: 'rejected' },
      { localRequestId: 'b', status: 'approved' },
      { localRequestId: 'c', status: 'approved', claim: claimFor('d1') },
    ]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/devices/terminal-requests/decisions');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['x-device-credential']).toBe('gw-secret');
  });

  it('posts acknowledged ids', async () => {
    const fetchImpl = vi.fn(async () => okJson({ acknowledged: true }));
    await make(fetchImpl as never).acknowledge(['a', 'b']);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/devices/terminal-requests/acknowledge');
    expect(JSON.parse(String(init.body))).toEqual({ localRequestIds: ['a', 'b'] });
  });

  it('posts could-not-apply reports and reads the ids the cloud recorded; a bad answer throws', async () => {
    const reports = [{ localRequestId: 'a', reason: 'lost' as const }];
    const fetchImpl = vi.fn(async () => okJson({ unapplied: ['a', 7] }));
    expect(await make(fetchImpl as never).reportUnapplied(reports)).toEqual({ unapplied: ['a'] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/devices/terminal-requests/unapplied');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ reports });

    await expect(
      make(vi.fn(async () => okJson({})) as never).reportUnapplied(reports)
    ).rejects.toThrow();
    await expect(
      make(vi.fn(async () => new Response('no', { status: 500 })) as never).reportUnapplied(reports)
    ).rejects.toThrow();
  });

  it('withdraws one request; 200 and 404 both mean the cloud holds nothing to approve', async () => {
    const fetchImpl = vi.fn(async () => okJson({ status: 'withdrawn' }));
    expect(await make(fetchImpl as never).withdraw('a')).toEqual({ kind: 'withdrawn' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/devices/terminal-requests/withdraw');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-device-credential']).toBe('gw-secret');
    expect(JSON.parse(String(init.body))).toEqual({ localRequestId: 'a' });

    const gone = make((async () => new Response('{}', { status: 404 })) as never);
    expect(await gone.withdraw('a')).toEqual({ kind: 'withdrawn' });
  });

  it('reads the already-approved conflict; any other refusal throws', async () => {
    const conflict = (body: unknown) =>
      make(
        (async () =>
          new Response(JSON.stringify(body), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          })) as never
      );
    expect(await conflict({ code: 'REQUEST_ALREADY_APPROVED' }).withdraw('a')).toEqual({
      kind: 'already_approved',
    });
    await expect(conflict({ code: 'SOMETHING_ELSE' }).withdraw('a')).rejects.toThrow('409');
    const down = make((async () => new Response('{}', { status: 503 })) as never);
    await expect(down.withdraw('a')).rejects.toThrow('503');
  });

  it('throws on a network failure or a non-2xx, without the credential in the message', async () => {
    const down = make((async () => {
      throw new Error('ECONNREFUSED');
    }) as never);
    await expect(down.decisions()).rejects.toThrow();
    const refused = make((async () => new Response('{}', { status: 401 })) as never);
    const err = await refused.acknowledge(['a']).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toContain('401');
    expect(String((err as Error).message)).not.toContain('gw-secret');
    const garbage = make((async () => okJson({ nope: true })) as never);
    await expect(garbage.submit([])).rejects.toThrow();
  });
});
