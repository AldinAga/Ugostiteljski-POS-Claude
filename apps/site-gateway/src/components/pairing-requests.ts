import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { sha256Hex, timingSafeEqualHex } from '../core/device-auth.js';
import type { CloudRedeemOutcome } from './device-pairing.js';

/**
 * Pairing by approval: a new till or kitchen screen opens the gateway and asks to be approved,
 * instead of somebody typing a code into it. The owner approves it in the cloud admin; the relay
 * worker carries the request up and the decision back. This store is the gateway's record of
 * those requests.
 *
 * What it guards:
 *   - The device polls with a 256-bit secret handed to it once, at creation. Only its SHA-256 is
 *     stored, compared timing-safe, so a copy of the SQLite file cannot poll anybody's request.
 *   - The credential an approval produces is handed out exactly once. It lives in an in-memory
 *     Map, never in SQLite: a credential on disk would outlive the one fetch it exists for. A
 *     restart in between loses it, and the device is told so honestly (`approved_lost`).
 *   - Every status change is a conditional UPDATE on the status it expects, and reports whether
 *     it won -- a relay answer and an expiry racing each other cannot both apply.
 */

/** How long a request waits for the owner before it expires. */
export const PAIRING_REQUEST_TTL_MS = 10 * 60 * 1000;
/** Pending requests one gateway holds at most; a flood cannot bury the owner's list. */
export const MAX_PENDING_REQUESTS = 5;
/** Draws before giving up on a unique verification number. 5 pending in 1e6 makes this moot. */
const MAX_CODE_DRAWS = 20;

/** The cloud's ceiling for one could-not-apply report (ReportUnappliedTerminalDecisionsDto). */
const MAX_UNAPPLIED_PER_REPORT = 50;

/**
 * Why a cloud approval ended up held by nobody. 'not_applied': this gateway never stored it (the
 * decision is still unacknowledged). 'lost': it was stored, then a restart lost the credential
 * before the device collected it.
 */
export type UnappliedReason = 'not_applied' | 'lost';

export type PairingRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'collected';

export interface PairingRequestRow {
  id: string;
  device_type: 'pos' | 'kds';
  suggested_name: string;
  verification_code: string;
  secret_hash: string;
  status: PairingRequestStatus;
  terminal_device_id: string | null;
  client_ip: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  relayed_at: string | null;
}

/**
 * The one-time body an approved device collects (the shape the retired code redeem returned, so
 * the apps' post-pairing step is unchanged). The locator token is the cloud's, so a device
 * approved on a till while the internet was down has none: after an address change it asks again.
 */
export type ApprovedOutcome = Omit<
  Extract<CloudRedeemOutcome, { ok: true }>,
  'ok' | 'locatorToken'
> & {
  locatorToken?: string;
};

/** What a decider (the relay, or a manager on a till) reads of a request: never its secret. */
export type DecidableRequest = Pick<
  PairingRequestRow,
  'id' | 'status' | 'terminal_device_id' | 'suggested_name' | 'device_type'
>;

export type CreatedPairingRequest = {
  id: string;
  secret: string;
  verificationCode: string;
  suggestedName: string;
  expiresAt: string;
};

const SUGGESTED_PREFIX: Record<'pos' | 'kds', string> = {
  pos: 'Kasa',
  kds: 'Kuhinjski ekran',
};

export class PairingRequestStore {
  /** Approved outcomes awaiting their single collection. Memory only, on purpose (see above). */
  private readonly outcomes = new Map<string, ApprovedOutcome>();

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now,
    /** Injectable for tests that force a collision; the real draw is crypto-random. */
    private readonly pickCode: () => number = () => crypto.randomInt(0, 1_000_000)
  ) {}

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  create(input: {
    deviceType: 'pos' | 'kds';
    clientIp: string;
  }): CreatedPairingRequest | { error: 'TOO_MANY_PENDING' } {
    // One transaction: the pending count, the uniqueness of the number and the insert must see
    // the same rows, or two parallel requests could both take the 5th slot or the same number.
    return this.db.transaction((): CreatedPairingRequest | { error: 'TOO_MANY_PENDING' } => {
      this.expireOld();
      const nowIso = this.nowIso();
      const pendingCodes = new Set(
        (
          this.db
            .prepare(
              `SELECT verification_code FROM pairing_request
               WHERE status = 'pending' AND expires_at > ?`
            )
            .all(nowIso) as Array<{ verification_code: string }>
        ).map((r) => r.verification_code)
      );
      if (pendingCodes.size >= MAX_PENDING_REQUESTS) return { error: 'TOO_MANY_PENDING' };

      let verificationCode: string | null = null;
      for (let i = 0; i < MAX_CODE_DRAWS && verificationCode === null; i++) {
        const candidate = String(this.pickCode()).padStart(6, '0');
        if (!pendingCodes.has(candidate)) verificationCode = candidate;
      }
      // Unreachable with a real random source; failing loudly beats handing out a duplicate the
      // owner could approve for the wrong screen.
      if (verificationCode === null) throw new Error('Could not draw a unique verification code');

      const active = this.db
        .prepare(`SELECT COUNT(*) AS c FROM device WHERE status = 'active' AND device_type = ?`)
        .get(input.deviceType) as { c: number };
      const suggestedName = `${SUGGESTED_PREFIX[input.deviceType]} ${active.c + 1}`;

      const id = crypto.randomUUID();
      const secret = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(this.now() + PAIRING_REQUEST_TTL_MS).toISOString();
      this.db
        .prepare(
          `INSERT INTO pairing_request (id, device_type, suggested_name, verification_code,
             secret_hash, status, client_ip, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
        .run(
          id,
          input.deviceType,
          suggestedName,
          verificationCode,
          sha256Hex(secret),
          input.clientIp,
          nowIso,
          expiresAt
        );
      return { id, secret, verificationCode, suggestedName, expiresAt };
    })();
  }

  /**
   * The row, only for the holder of its secret. Unknown id and wrong secret are the same null,
   * so the caller cannot answer them differently by accident.
   */
  findForDevice(id: string, secret: string): PairingRequestRow | null {
    const row = this.db.prepare('SELECT * FROM pairing_request WHERE id = ?').get(id) as
      PairingRequestRow | undefined;
    // Hash even when the row is missing, so an unknown id costs the same as a wrong secret.
    const digest = sha256Hex(secret);
    if (!row || !timingSafeEqualHex(row.secret_hash, digest)) return null;
    return row;
  }

  /**
   * The relay's read of a request it holds a cloud decision for: the state only, never the secret
   * digest. Lets the relay tell "already applied" from "never applied" when a decision comes again;
   * a till's local approval reads the type and suggested name from it.
   */
  findForRelay(id: string): DecidableRequest | null {
    return (
      (this.db
        .prepare(
          `SELECT id, status, terminal_device_id, suggested_name, device_type
           FROM pairing_request WHERE id = ?`
        )
        .get(id) as DecidableRequest | undefined) ?? null
    );
  }

  /** Requests still waiting for the owner, oldest first. A request past its expiry is not one. */
  listPending(): PairingRequestRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pairing_request WHERE status = 'pending' AND expires_at > ?
         ORDER BY created_at, rowid`
      )
      .all(this.nowIso()) as PairingRequestRow[];
  }

  /** Pending requests the cloud has not been told about yet. */
  listUnrelayed(): PairingRequestRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pairing_request
         WHERE status = 'pending' AND relayed_at IS NULL AND expires_at > ?
         ORDER BY created_at, rowid`
      )
      .all(this.nowIso()) as PairingRequestRow[];
  }

  /**
   * The cloud now holds the request. If a till approved it while the submit carrying it was in
   * flight, the cloud's copy is pending for a device that is already paired, so a withdraw is owed
   * from this moment. An approval before this point can only be a till's: the cloud cannot approve
   * a request it does not hold yet.
   */
  markRelayed(id: string): void {
    this.db
      .prepare(
        `UPDATE pairing_request SET relayed_at = ?,
           withdraw_owed = CASE WHEN status IN ('approved', 'collected') THEN 1 ELSE withdraw_owed END
         WHERE id = ? AND relayed_at IS NULL`
      )
      .run(this.nowIso(), id);
  }

  /**
   * Only a pending request still inside its lifetime can be approved: once it has run out the
   * device has been told "expired", and approving it then would mint a terminal nobody collects.
   */
  markApproved(id: string, terminalDeviceId: string): boolean {
    const nowIso = this.nowIso();
    return (
      this.db
        .prepare(
          `UPDATE pairing_request SET status = 'approved', terminal_device_id = ?, decided_at = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`
        )
        .run(terminalDeviceId, nowIso, id, nowIso).changes === 1
    );
  }

  /**
   * Claims the request as approved and stores its terminal in ONE transaction, claim first. An
   * expiry that passed since the caller last looked makes the claim change nothing, so the
   * terminal is never inserted; a store that refuses rolls the claim back to pending. Without
   * this a terminal could be stored for a request the device was already told had expired.
   */
  approveWith<T extends { ok: boolean }>(
    id: string,
    terminalDeviceId: string,
    storeTerminal: () => T
  ): { kind: 'not_pending' } | { kind: 'refused'; result: T } | { kind: 'stored'; result: T } {
    const refused = Symbol('refused');
    let result: T | null = null;
    try {
      return this.db.transaction(() => {
        if (!this.markApproved(id, terminalDeviceId)) return { kind: 'not_pending' as const };
        result = storeTerminal();
        if (!result.ok) throw refused; // undo the claim; the request stays pending
        return { kind: 'stored' as const, result };
      })();
    } catch (err) {
      if (err === refused && result !== null) return { kind: 'refused', result };
      throw err;
    }
  }

  /**
   * A till's approval while the cloud is unreachable: approveWith, plus, in the same transaction,
   * the withdraw it owes the cloud when the cloud already holds the request (relayed). Owed on disk,
   * so a restart before the internet returns still withdraws it; until then the owner would be
   * offered a device that is already paired.
   */
  approveLocally<T extends { ok: boolean }>(
    id: string,
    terminalDeviceId: string,
    storeTerminal: () => T
  ): { kind: 'not_pending' } | { kind: 'refused'; result: T } | { kind: 'stored'; result: T } {
    return this.db.transaction(() => {
      const approval = this.approveWith(id, terminalDeviceId, storeTerminal);
      if (approval.kind === 'stored') {
        this.db
          .prepare(
            'UPDATE pairing_request SET withdraw_owed = 1 WHERE id = ? AND relayed_at IS NOT NULL'
          )
          .run(id);
      }
      return approval;
    })();
  }

  /** Requests whose cloud copy the relay still has to withdraw, oldest first. */
  listWithdrawOwed(): string[] {
    return (
      this.db
        .prepare(
          'SELECT id FROM pairing_request WHERE withdraw_owed = 1 ORDER BY created_at, rowid'
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /** The cloud no longer offers it (withdrawn there, or it was decided there): nothing owed. */
  settleWithdraw(id: string): void {
    this.db.prepare('UPDATE pairing_request SET withdraw_owed = 0 WHERE id = ?').run(id);
  }

  /**
   * Records that the cloud is owed a "could not apply" report for this request, so it revokes a
   * terminal nobody will ever hold. On disk (a restart keeps owing it). True only when it was not
   * already owed, so the caller logs the case once instead of on every 2 s poll.
   */
  oweUnapplied(id: string, reason: UnappliedReason, cloudDeviceId: string | null): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO pairing_unapplied_owed
             (local_request_id, reason, cloud_device_id, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(id, reason, cloudDeviceId, this.nowIso()).changes === 1
    );
  }

  /** Owed could-not-apply reports, oldest first, at most one cloud call's worth. */
  listUnappliedOwed(): Array<{ localRequestId: string; reason: UnappliedReason }> {
    return (
      this.db
        .prepare(
          `SELECT local_request_id, reason FROM pairing_unapplied_owed
           ORDER BY created_at, rowid LIMIT ?`
        )
        .all(MAX_UNAPPLIED_PER_REPORT) as Array<{
        local_request_id: string;
        reason: UnappliedReason;
      }>
    ).map((r) => ({ localRequestId: r.local_request_id, reason: r.reason }));
  }

  /** The cloud took these reports: nothing is owed for them any more. */
  settleUnapplied(ids: string[]): void {
    const del = this.db.prepare('DELETE FROM pairing_unapplied_owed WHERE local_request_id = ?');
    this.db.transaction(() => {
      for (const id of ids) del.run(id);
    })();
  }

  /**
   * Ends a still-pending request whose cloud approval could not be applied. The device's only way
   * forward is to ask again, and 'expired' is the status whose screen says exactly that (Zatraži
   * ponovo) -- left pending, it would wait out the full 10 minutes for an approval that the cloud
   * has already recorded as not applied and will never send again.
   */
  endUnapplied(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE pairing_request SET status = 'expired' WHERE id = ? AND status = 'pending'`
        )
        .run(id).changes === 1
    );
  }

  markRejected(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE pairing_request SET status = 'rejected', decided_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(this.nowIso(), id).changes === 1
    );
  }

  markCollected(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE pairing_request SET status = 'collected' WHERE id = ? AND status = 'approved'`
        )
        .run(id).changes === 1
    );
  }

  /** Flips every pending request past its lifetime to expired. Returns how many. */
  expireOld(): number {
    return this.db
      .prepare(
        `UPDATE pairing_request SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`
      )
      .run(this.nowIso()).changes;
  }

  attachOutcome(id: string, outcome: ApprovedOutcome): void {
    this.outcomes.set(id, outcome);
  }

  /** The outcome, once: taking it deletes it, so a second fetch can never see the credential. */
  takeOutcome(id: string): ApprovedOutcome | null {
    const outcome = this.outcomes.get(id) ?? null;
    this.outcomes.delete(id);
    return outcome;
  }
}
