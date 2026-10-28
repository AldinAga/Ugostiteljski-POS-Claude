import type { Logger } from '../core/logger.js';
import { inFlightWork } from '../core/in-flight.js';
import type { DevicePairingService } from './device-pairing.js';
import type { PairingRequestStore } from './pairing-requests.js';
import type { TerminalDecision, TerminalRequestClient } from './cloud-terminal-claim.js';

export type { TerminalDecision, TerminalRequestClient } from './cloud-terminal-claim.js';

/**
 * Carries pairing requests from this gateway to the cloud, and the owner's decisions back.
 *
 * Each tick: expire what ran out, push the requests the cloud has not seen, settle what is owed
 * (withdraws, could-not-apply reports), fetch the decisions it has not had acknowledged, apply
 * them locally, and acknowledge exactly the ones applied.
 *
 * What it guards:
 *   - Never fake success. A decision is acknowledged only after its local state is written: the
 *     terminal row stored and the request marked approved (or the request marked rejected). If
 *     anything before the acknowledge fails, the cloud keeps reporting the decision and the next
 *     tick applies it then.
 *   - Never two local rows. A decision that comes again (the acknowledge was lost) is recognised
 *     by the request already being approved with that very terminal id, and is acknowledged
 *     without storing anything. The device row's primary key is the cloud id as a second stop.
 *   - No orphan in the cloud. An approval this gateway cannot apply (its copy expired or is gone,
 *     a till approved it under another terminal, the claim is missing or for another place, the
 *     local store failed) is never acknowledged as if applied, and never left hanging either: the
 *     relay owes the cloud a "could not apply" report (on disk), and the cloud revokes that
 *     terminal, clears its locator and stops reporting it. Each case is logged once, when it
 *     becomes owed, not on every 2 s poll.
 *   - Quiet when idle, never idle while owing. With no pending request, no acknowledgement owed,
 *     no withdraw owed and no could-not-apply report owed, a tick makes no cloud call at all.
 *   - A till's approval is taken back in the cloud. A request a manager approved on a till while
 *     the cloud was unreachable is still pending there, offered to the owner; the relay withdraws
 *     it (owed on disk, so a restart keeps owing it). If the owner approved it first, the cloud
 *     terminal is held by nobody and is reported as not applied, so the cloud revokes it.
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

/** One phrase for both ways a request ends up approved twice, so the case is found by one search. */
const ALSO_APPROVED_MESSAGE =
  'A pairing request approved on a till while the cloud was unreachable was also approved in the cloud';

/** What applying one decision came to. */
type Applied = 'acknowledge' | 'unapplied';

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
    // Owed work counts as work: a till's approval, or an approval that could not be applied, can
    // leave nothing pending here while the cloud still offers or reports the request.
    const owedWithdraws = this.store.listWithdrawOwed();
    if (
      this.store.listPending().length === 0 &&
      this.owedAcks.size === 0 &&
      owedWithdraws.length === 0 &&
      this.store.listUnappliedOwed().length === 0
    ) {
      return;
    }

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

    // Before the decisions: a withdraw refused as "already approved" proves the cloud approval
    // committed, so the decisions fetched next carry it, and it is reported as not applied.
    for (const id of owedWithdraws) {
      const outcome = await this.cloud(() => this.client.withdraw(id));
      if (!outcome) return; // still owed (on disk): sent again next tick
      if (outcome.value.kind === 'already_approved') {
        this.logger.error(
          { localRequestId: id },
          `${ALSO_APPROVED_MESSAGE}; its cloud terminal is revoked when that approval arrives`
        );
      }
      // Withdrawn, or decided in the cloud first: either way nothing is left to take back, and
      // retrying an "already approved" would only loop.
      this.store.settleWithdraw(id);
    }

    // Reports owed from an earlier tick (or before a restart) go before the decisions: once the
    // cloud has them it no longer reports those approvals, so they are not applied a second time.
    if (!(await this.reportOwedUnapplied())) return;

    const fetched = await this.cloud(() => this.client.decisions());
    if (!fetched) return;
    const decisions = fetched.value;
    const reportedNow = new Set(decisions.map((d) => d.localRequestId));
    // An owed acknowledgement the cloud no longer reports was delivered after all (only its
    // answer was lost); stop polling for it.
    for (const id of this.owedAcks) if (!reportedNow.has(id)) this.owedAcks.delete(id);

    const applied: string[] = [];
    let owesReports = false;
    for (const decision of decisions) {
      try {
        const result = this.apply(decision);
        if (result === 'acknowledge') applied.push(decision.localRequestId);
        else owesReports = true;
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
    // Reported in the same tick when the cloud answers; owed on disk until then.
    if (owesReports) await this.reportOwedUnapplied();
  }

  /**
   * Sends every owed could-not-apply report. True when nothing is left owed. An id the cloud did
   * not claim (it was acknowledged, decided otherwise or is unknown there) is settled as well:
   * there is nothing more the cloud can do for it, and resending it would only loop.
   */
  private async reportOwedUnapplied(): Promise<boolean> {
    const owed = this.store.listUnappliedOwed();
    if (owed.length === 0) return true;
    const reported = await this.cloud(() => this.client.reportUnapplied(owed));
    if (!reported) return false; // still owed (on disk): sent again next tick
    this.store.settleUnapplied(owed.map((o) => o.localRequestId));
    this.logger.info(
      { reported: owed.length, revokedInCloud: reported.value.unapplied },
      'Reported pairing approvals this gateway could not apply; the cloud revoked their terminals'
    );
    return true;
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

  /**
   * Applies one decision locally. 'acknowledge' when its local state is written and it may be
   * acknowledged; 'unapplied' when it can never be applied here and a report is now owed. A local
   * error throws, and the decision stays unacknowledged for the next poll.
   */
  private apply(decision: TerminalDecision): Applied {
    const id = decision.localRequestId;
    const row = this.store.findForRelay(id);

    if (decision.status === 'rejected') {
      // Nothing to store beyond the status. A request that already ended (expired, or this
      // rejection applied before) has nothing left to change, so it is acknowledged as well.
      if (row?.status === 'pending') this.store.markRejected(id);
      return 'acknowledge';
    }

    const { claim } = decision;
    if (!claim) {
      return this.unapplied(
        id,
        null,
        'The cloud reported an approval without the terminal to store; reported as not applied'
      );
    }

    if (row && (row.status === 'approved' || row.status === 'collected')) {
      if (row.terminal_device_id === claim.deviceId) {
        return 'acknowledge'; // applied on an earlier tick whose acknowledgement was lost
      }
      // A till approved it while the cloud was unreachable, and the owner approved the cloud copy
      // too. The till's terminal is the one paired; the cloud's is held by nobody, so it is
      // reported as not applied and the cloud revokes it. Nothing is left to withdraw.
      this.store.settleWithdraw(id);
      return this.unapplied(
        id,
        claim.deviceId,
        `${ALSO_APPROVED_MESSAGE}; nothing was stored and the cloud terminal is reported as not applied`
      );
    }

    if (row?.status !== 'pending') {
      // Expired, rejected or unknown here: the device was already told so, and storing the
      // terminal now would mint a credential nobody collects.
      return this.unapplied(
        id,
        claim.deviceId,
        'The cloud approved a pairing request this gateway no longer holds as pending; nothing was stored, reported as not applied',
        { localStatus: row?.status ?? null }
      );
    }

    // Claim, then store, in one transaction: the request may have run out during the cloud calls
    // since this tick's expireOld, and then nothing may be stored. A mismatch or insert failure is
    // logged inside storeCloudTerminal, with the cloud device id; it becomes owed here, so it is
    // never retried (and never re-logged) on the next poll.
    const approval = this.store.approveWith(id, claim.deviceId, () =>
      this.pairing.storeCloudTerminal(claim, row.suggested_name)
    );
    if (approval.kind === 'not_pending') {
      return this.unapplied(
        id,
        claim.deviceId,
        'A pairing request expired before its approval could be applied; nothing was stored, reported as not applied'
      );
    }
    const outcome = approval.result;
    if (approval.kind === 'refused' || !outcome.ok) {
      return this.unapplied(
        id,
        claim.deviceId,
        'A pairing approval could not be stored on the gateway; reported as not applied'
      );
    }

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
    return 'acknowledge';
  }

  /**
   * Owes the cloud a could-not-apply report for this approval and ends the local request if it is
   * still waiting (its device asks again). Logged once: only when the report first becomes owed.
   */
  private unapplied(
    id: string,
    cloudDeviceId: string | null,
    message: string,
    extra: Record<string, unknown> = {}
  ): 'unapplied' {
    if (this.store.oweUnapplied(id, 'not_applied', cloudDeviceId)) {
      this.logger.error({ localRequestId: id, cloudDeviceId, ...extra }, message);
    }
    this.store.endUnapplied(id);
    return 'unapplied';
  }
}
