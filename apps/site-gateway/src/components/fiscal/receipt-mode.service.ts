import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { DEFAULT_COMPLIANCE_MODE } from '@platform/fiscal-rs';

/**
 * Fiscal or non-fiscal receipt, and the per-location training (test) mode behind the choice.
 *
 * The owner's rule: a location that is not yet selling for real may print a bill that is not a
 * fiscal receipt, so the debt can be seen and fiscalised by hand later, and it may run in a test
 * mode whose documents say so and never reach a real PFR. It must never become a way to skip
 * fiscalisation of real, paid turnover:
 *  - 'non_fiscal' closes a bill when the location is in training mode OR is not an obligor
 *    (compliance mode 'optional'). An obligor ('required', or no profile) therefore gets it only
 *    while training, which ends for good with its first real fiscal receipt; a non-obligor always;
 *  - training can be on only until the location has issued one real fiscal receipt, after which it
 *    is off for good (closed_at is written once and never cleared);
 *  - only the owner switches it (the route asks for fiscal.training.manage) and each switch is
 *    recorded.
 */

export type ReceiptKind = 'fiscal' | 'training' | 'non_fiscal';
export type RequestedKind = 'fiscal' | 'non_fiscal';

export type ReceiptModeCode =
  | 'TRAINING_CLOSED'
  | 'REAL_RECEIPT_PENDING'
  | 'NON_FISCAL_NOT_ALLOWED'
  | 'RECEIPT_KIND_NOT_ON_CLOSING_PAYMENT'
  | 'ORDER_CLOSED_NON_FISCAL';

export class ReceiptModeError extends Error {
  constructor(
    readonly code: ReceiptModeCode,
    message: string
  ) {
    super(message);
    this.name = 'ReceiptModeError';
  }
}

export interface ReceiptScope {
  tenantId: string;
  locationId: string;
}

export interface ReceiptModeStatus {
  /** Training is on right now at this location. */
  trainingMode: boolean;
  /**
   * Training is switched on but suspended: a real receipt waits for the PFR or gave up, so new
   * bills close as real. The till should say so; trainingMode is false meanwhile.
   */
  trainingSuspended: boolean;
  /** Training could still be switched on (no real fiscal receipt has been issued here). */
  trainingAvailable: boolean;
  complianceMode: string;
  /** The till may offer "non-fiscal" for the closing payment of an open bill. */
  canChooseNonFiscal: boolean;
}

export interface ReceiptActor {
  employeeId?: string | null;
  deviceId?: string | null;
}

export class ReceiptModeService {
  constructor(private readonly db: Database.Database) {}

  /**
   * Has this location issued a real fiscal receipt? A real one is a succeeded 'fiscal' document
   * with a number the PFR gave (not MOCK-, not training). Read from the documents themselves, so a
   * location that issued one before this table existed is closed too; the first sighting is
   * written to fiscal_training_state and never undone.
   */
  hasIssuedRealReceipt(scope: ReceiptScope): boolean {
    return this.realReceiptIssued(scope);
  }

  /** A real receipt exists or may exist: issued, or still waiting for / given up by the PFR. */
  holdsRealReceipt(scope: ReceiptScope): boolean {
    return this.realReceiptIssued(scope) || this.realReceiptWaiting(scope);
  }

  private realReceiptIssued(scope: ReceiptScope): boolean {
    const state = this.db
      .prepare(
        'SELECT closed_at FROM fiscal_training_state WHERE tenant_id = ? AND location_id = ?'
      )
      .get(scope.tenantId, scope.locationId) as { closed_at: string | null } | undefined;
    if (state?.closed_at) return true;
    const real = this.db
      .prepare(
        `SELECT 1 AS x FROM fiscal_documents
          WHERE tenant_id = ? AND location_id = ? AND status = 'succeeded'
            AND receipt_kind = 'fiscal' AND invoice_type != 'Training'
            AND invoice_number IS NOT NULL AND invoice_number NOT LIKE 'MOCK-%' LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId);
    if (!real) return false;
    this.closeTraining(scope, null);
    return true;
  }

  /**
   * A real (not training) fiscal document that is not settled: still waiting for the PFR, or a sale
   * that gave up (failed_terminal, which includes one parked as PAYMENT_VOIDED_CHECK_PFR because the
   * PFR may have issued it). Either is a real receipt that exists or may exist, so the location is
   * not a place that can start selling in test mode. A given-up storno is not counted: it releases
   * its slot and is simply issued again from the till.
   */
  private realReceiptWaiting(scope: ReceiptScope): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 AS x FROM fiscal_documents
          WHERE tenant_id = ? AND location_id = ? AND receipt_kind = 'fiscal'
            AND invoice_type != 'Training'
            AND (status IN ('pending', 'failed_retryable')
                 OR (status = 'failed_terminal' AND transaction_type = 'Sale'))
          LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId);
  }

  private closeTraining(scope: ReceiptScope, actor: ReceiptActor | null): void {
    const tx = this.db.transaction(() => {
      const before = this.readEnabled(scope);
      this.db
        .prepare(
          `INSERT INTO fiscal_training_state (tenant_id, location_id, enabled, closed_at)
           VALUES (?, ?, 0, datetime('now'))
           ON CONFLICT(tenant_id, location_id) DO UPDATE SET
             enabled = 0, closed_at = COALESCE(closed_at, datetime('now')), updated_at = datetime('now')`
        )
        .run(scope.tenantId, scope.locationId);
      if (before) this.record(scope, actor, true, false);
    });
    tx();
  }

  private readEnabled(scope: ReceiptScope): boolean {
    const row = this.db
      .prepare('SELECT enabled FROM fiscal_training_state WHERE tenant_id = ? AND location_id = ?')
      .get(scope.tenantId, scope.locationId) as { enabled: number } | undefined;
    return row?.enabled === 1;
  }

  private record(
    scope: ReceiptScope,
    actor: ReceiptActor | null,
    before: boolean,
    after: boolean
  ): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_training_changes
           (id, tenant_id, location_id, employee_id, device_id, before_enabled, after_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        scope.tenantId,
        scope.locationId,
        actor?.employeeId ?? null,
        actor?.deviceId ?? null,
        before ? 1 : 0,
        after ? 1 : 0
      );
  }

  /** The location's compliance mode; no active profile is the blocking default ('required'). */
  complianceMode(scope: ReceiptScope): string {
    const row = this.db
      .prepare(
        `SELECT fiscal_compliance_mode AS m FROM fiscal_profiles
          WHERE tenant_id = ? AND location_id = ? AND active = 1 ORDER BY created_at ASC LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId) as { m: string } | undefined;
    return row?.m ?? DEFAULT_COMPLIANCE_MODE;
  }

  /**
   * Training is in effect only while no real receipt exists or may exist. A bill closed as real
   * before training was switched on can still get its document afterwards; if that document waits
   * or gave up, the location has started selling for real, so new bills must not be training ones.
   * Suspended, not closed: closed_at stays reserved for a receipt the PFR actually issued, so a
   * given-up one that is then resolved does not end training by accident.
   */
  private trainingInEffect(scope: ReceiptScope): boolean {
    return (
      this.readEnabled(scope) && !this.realReceiptIssued(scope) && !this.realReceiptWaiting(scope)
    );
  }

  isTraining(scope: ReceiptScope): boolean {
    return this.trainingInEffect(scope);
  }

  status(scope: ReceiptScope): ReceiptModeStatus {
    const trainingAvailable = !this.realReceiptIssued(scope);
    const trainingMode = this.trainingInEffect(scope);
    const complianceMode = this.complianceMode(scope);
    return {
      trainingMode,
      // Switched on but held back by a real receipt that waits or gave up: bills go to the real PFR.
      trainingSuspended:
        !trainingMode &&
        trainingAvailable &&
        this.readEnabled(scope) &&
        this.realReceiptWaiting(scope),
      trainingAvailable,
      complianceMode,
      // Either condition is enough: an obligor ('required', or no profile) only while training; a
      // non-obligor ('optional') always, and then 'fiscal' stays available when a device exists.
      canChooseNonFiscal: trainingMode || complianceMode === 'optional',
    };
  }

  /** Owner switches training on or off. Enabling after a real receipt was issued is refused for good. */
  setTraining(scope: ReceiptScope, enabled: boolean, actor: ReceiptActor): ReceiptModeStatus {
    const tx = this.db.transaction(() => {
      if (enabled && this.realReceiptIssued(scope)) {
        throw new ReceiptModeError(
          'TRAINING_CLOSED',
          'Test režim više nije moguć: ovaj objekat je izdao pravi fiskalni račun.'
        );
      }
      // A real receipt still waiting for the PFR is a real receipt about to exist: switching to
      // training now would let the location go on selling in test mode with one in flight.
      if (enabled && this.realReceiptWaiting(scope)) {
        throw new ReceiptModeError(
          'REAL_RECEIPT_PENDING',
          'Test režim se ne može uključiti dok pravi fiskalni račun čeka slanje ili nije izdat.'
        );
      }
      const before = this.readEnabled(scope);
      this.db
        .prepare(
          `INSERT INTO fiscal_training_state (tenant_id, location_id, enabled) VALUES (?, ?, ?)
           ON CONFLICT(tenant_id, location_id) DO UPDATE SET
             enabled = excluded.enabled, updated_at = datetime('now')`
        )
        .run(scope.tenantId, scope.locationId, enabled ? 1 : 0);
      if (before !== enabled) this.record(scope, actor, before, enabled);
    });
    tx();
    return this.status(scope);
  }

  /**
   * Decides the receipt kind of a payment, INSIDE the payment's transaction and before anything is
   * written, so a refusal leaves no payment behind. Only the payment that closes the bill carries a
   * choice: an earlier part-payment answers null, and asking it for 'non_fiscal' is refused.
   */
  resolveClosing(
    scope: ReceiptScope,
    orderId: string,
    requested: RequestedKind | undefined,
    closes: boolean
  ): ReceiptKind | null {
    if (!closes) {
      if (requested === 'non_fiscal') {
        throw new ReceiptModeError(
          'RECEIPT_KIND_NOT_ON_CLOSING_PAYMENT',
          'Nefiskalni izbor važi samo za uplatu koja zatvara račun.'
        );
      }
      return null;
    }
    const status = this.status(scope);
    if (requested === 'non_fiscal') {
      const hasFiscal = this.db
        .prepare(
          `SELECT 1 AS x FROM fiscal_documents
            WHERE tenant_id = ? AND location_id = ? AND order_id = ? LIMIT 1`
        )
        .get(scope.tenantId, scope.locationId, orderId);
      if (!status.canChooseNonFiscal || hasFiscal) {
        throw new ReceiptModeError(
          'NON_FISCAL_NOT_ALLOWED',
          'Nefiskalni račun nije dozvoljen: obveznik ga može izdati samo u test režimu, neobveznik uvek.'
        );
      }
      return 'non_fiscal';
    }
    return status.trainingMode ? 'training' : 'fiscal';
  }

  /** A bill closed as non-fiscal must never be fiscalised afterwards by another route. */
  assertNotClosedNonFiscal(scope: ReceiptScope, orderId: string): void {
    const row = this.db
      .prepare(
        `SELECT receipt_kind AS k FROM local_orders
          WHERE id = ? AND tenant_id = ? AND location_id = ?`
      )
      .get(orderId, scope.tenantId, scope.locationId) as { k: string | null } | undefined;
    if (row?.k === 'non_fiscal') {
      throw new ReceiptModeError(
        'ORDER_CLOSED_NON_FISCAL',
        'Račun je zatvoren kao nefiskalni i ne može se naknadno fiskalizovati ovom rutom.'
      );
    }
  }

  recordProforma(
    scope: ReceiptScope,
    orderId: string,
    actor: ReceiptActor,
    totalMinor: number,
    paidMinor: number
  ): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_proforma_prints
           (id, tenant_id, location_id, order_id, employee_id, device_id, total_minor, paid_minor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        scope.tenantId,
        scope.locationId,
        orderId,
        actor.employeeId ?? null,
        actor.deviceId ?? null,
        totalMinor,
        paidMinor
      );
  }
}
