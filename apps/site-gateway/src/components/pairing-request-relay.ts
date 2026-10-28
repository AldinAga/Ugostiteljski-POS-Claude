import type { Logger } from '../core/logger.js';
import { inFlightWork } from '../core/in-flight.js';
import type { DevicePairingService } from './device-pairing.js';
import type { PairingRequestStore } from './pairing-requests.js';
import type { TerminalDecision, TerminalRequestClient } from './cloud-terminal-claim.js';

export type { TerminalDecision, TerminalRequestClient } from './cloud-terminal-claim.js';

/**
 * Carries pairing requests from this gateway to the cloud, and the owner's decisions back.
 *
 * Each tick: expire what ran out, push the requests the cloud has not seen, fetch the decisions
 * it has not had acknowledged, apply them locally, and acknowledge exactly the ones applied.
 *
 * What it guards:
 *   - Never fake success. A decision is acknowledged only after its local state is written: the
 *     terminal row stored and the request marked approved (or the request marked rejected). If
 *     anything before the acknowledge fails, the cloud keeps reporting the decision and the next
 *     tick applies it then.
 *   - Never two local rows. A decision that comes again (the acknowledge was lost) is recognised
 *     by the request already being approved with that very terminal id, and is acknowledged
 *     without storing anything. The device row's primary key is the cloud id as a second stop.
 *   - Quiet when idle. With no pending request and no acknowledgement owed, a tick makes no cloud
 *     call at all; a claim-less approval therefore stops being polled once its request expires.
 *   - Nothing secret in the log: request ids and cloud device ids only, never the locator, the
 *     minted credential or the device's poll secret.
 */

export interface PairingRequestRelayDeps {
  /** The ONE store main.ts shares with the routes; outcomes live in its memory. */
  store: PairingRequestStore;
  pairing: DevicePairingService;
  client: TerminalRequestClient;
  logger: Logger;
  intervalMs?: number;
}

/** A pending request's device polls every 2 s; the relay keeps the same cadence. */
const DEFAULT_INTERVAL_MS = 2000;

export class PairingRequestRelay {
  private readonly store: PairingRequestStore;
  private readonly pairing: DevicePairingService;
  private readonly client: TerminalRequestClient;
  private readonly logger: Logger;
  private readonly intervalMs: number;

  private running = false;
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  private reachable = true;
  /** Applied locally, acknowledgement not yet delivered. Keeps the relay polling until it is. */
  private readonly owedAcks = new Set<string>();
  /** Decisions that cannot be applied, already logged once: a 2 s poll must not repeat them. */
  private readonly reported = new Set<string>();

  constructor(deps: PairingRequestRelayDeps) {
    this.store = deps.store;
    this.pairing = deps.pairing;
    this.client = deps.client;
    this.logger = deps.logger;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /**
   * Whether the last cloud call of this relay succeeded. Starts true (nothing has failed yet);
   * a till that wants to approve offline reads it to decide whether the cloud can be asked.
   */
  get cloudReachable(): boolean {
    return this.reachable;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info({ intervalMs: this.intervalMs }, 'Pairing request relay started');
    this.schedule();
  }

  /** A timeout chain, so a slow tick delays the next one instead of piling up behind it. */
  private schedule(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('pairing-request-relay', this.tick())
        .catch((error) => {
          this.logger.error({ err: error }, 'Pairing request relay tick threw unexpectedly');
        })
        .finally(() => this.schedule());
    }, this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.logger.info('Pairing request relay stopped');
  }

  async tick(): Promise<void> {
    if (this.ticking) return; // a slow cloud must not let two ticks apply the same decision
    this.ticking = true;
    try {
      await this.relayOnce();
    } finally {
      this.ticking = false;
    }
  }

  private async relayOnce(): Promise<void> {
    this.store.expireOld();
    if (this.store.listPending().length === 0 && this.owedAcks.size === 0) return;

    // Only the cloud calls decide cloudReachable. A local failure is logged as one and never
    // reported as "unreachable": a till reading the flag would offer offline approval wrongly.
    const unrelayed = this.store.listUnrelayed();
    if (unrelayed.length > 0) {
      const submitted = await this.cloud(() =>
        this.client.submit(
          unrelayed.map((r) => ({
            localRequestId: r.id,
            deviceType: r.device_type,
            suggestedName: r.suggested_name,
            verificationCode: r.verification_code,
            expiresAt: r.expires_at,
          }))
        )
      );
      if (!submitted) return;
      // Only what the cloud says it holds. The rest (its 5-pending cap) stays unrelayed and is
      // sent again next tick, once a slot is free.
      const sent = new Set(unrelayed.map((r) => r.id));
      for (const id of submitted.value.accepted) if (sent.has(id)) this.store.markRelayed(id);
    }

    const fetched = await this.cloud(() => this.client.decisions());
    if (!fetched) return;
    const decisions = fetched.value;
    const reportedNow = new Set(decisions.map((d) => d.localRequestId));
    // An owed acknowledgement the cloud no longer reports was delivered after all (only its
    // answer was lost); stop polling for it.
    for (const id of this.owedAcks) if (!reportedNow.has(id)) this.owedAcks.delete(id);
    for (const id of this.reported) if (!reportedNow.has(id)) this.reported.delete(id);

    const applied: string[] = [];
    for (const decision of decisions) {
      try {
        if (this.apply(decision)) applied.push(decision.localRequestId);
      } catch (error) {
        // This one stays unacknowledged and comes again next poll; the others still apply.
        this.logger.error(
          { err: error, localRequestId: decision.localRequestId },
          'Could not apply a pairing decision on the gateway; left unacknowledged'
        );
      }
    }
    for (const id of applied) this.owedAcks.add(id);
    if (applied.length > 0) {
      const acked = await this.cloud(() => this.client.acknowledge(applied));
      if (!acked) return; // still owed: the next poll sees them again and acknowledges them
      for (const id of applied) this.owedAcks.delete(id);
    }
  }

  /** Runs one cloud call; its success or failure is what cloudReachable reports. */
  private async cloud<T>(call: () => Promise<T>): Promise<{ value: T } | null> {
    try {
      const value = await call();
      this.reachable = true;
      return { value };
    } catch (error) {
      this.reachable = false;
      this.logger.warn(
        { err: error },
        'Pairing request relay could not reach the cloud; will retry'
      );
      return null;
    }
  }

  /** Applies one decision locally. True when its local state is written and it may be acked. */
  private apply(decision: TerminalDecision): boolean {
    const id = decision.localRequestId;
    const row = this.store.findForRelay(id);

    if (decision.status === 'rejected') {
      // Nothing to store beyond the status. A request that already ended (expired, or this
      // rejection applied before) has nothing left to change, so it is acknowledged as well.
      if (row?.status === 'pending') this.store.markRejected(id);
      return true;
    }

    const { claim } = decision;
    if (!claim) {
      this.reportOnce(
        id,
        { localRequestId: id },
        'The cloud reported an approval without the terminal to store; left unacknowledged'
      );
      return false;
    }

    if (
      row &&
      (row.status === 'approved' || row.status === 'collected') &&
      row.terminal_device_id === claim.deviceId
    ) {
      return true; // applied on an earlier tick whose acknowledgement was lost
    }

    if (row?.status !== 'pending') {
      // Expired, rejected or unknown here: the device was already told so, and storing the
      // terminal now would mint a credential nobody collects.
      this.reportOnce(
        id,
        { localRequestId: id, cloudDeviceId: claim.deviceId, localStatus: row?.status ?? null },
        'The cloud approved a pairing request this gateway no longer holds as pending; nothing was stored. Revoke this cloud device'
      );
      return false;
    }

    // Claim, then store, in one transaction: the request may have run out during the cloud calls
    // since this tick's expireOld, and then nothing may be stored. Mismatch and insert failure
    // are logged inside storeCloudTerminal, with the cloud device id.
    const approval = this.store.approveWith(id, claim.deviceId, () =>
      this.pairing.storeCloudTerminal(claim, row.suggested_name)
    );
    if (approval.kind === 'not_pending') {
      this.reportOnce(
        id,
        { localRequestId: id, cloudDeviceId: claim.deviceId },
        'A pairing request expired before its approval could be applied; nothing was stored. Revoke this cloud device'
      );
      return false;
    }
    const outcome = approval.result;
    if (approval.kind === 'refused' || !outcome.ok) return false;

    this.store.attachOutcome(id, {
      device: outcome.device,
      credential: outcome.credential,
      locatorToken: outcome.locatorToken,
      deviceType: outcome.deviceType,
      kitchenStationId: outcome.kitchenStationId,
    });
    this.logger.info(
      { localRequestId: id, deviceId: claim.deviceId, deviceType: claim.deviceType },
      'Pairing request approved by the owner; terminal stored'
    );
    return true;
  }

  private reportOnce(id: string, fields: Record<string, unknown>, message: string): void {
    if (this.reported.has(id)) return;
    this.reported.add(id);
    this.logger.error(fields, message);
  }
}
