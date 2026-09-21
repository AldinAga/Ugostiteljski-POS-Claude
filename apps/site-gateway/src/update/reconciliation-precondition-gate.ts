import { statfsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { PreconditionGate } from './update-manager.service.js';

/**
 * Real ADR-0021 step 6 precondition gate — replaces
 * `AlwaysAllowPreconditionGate` for production wiring. Checks the two
 * conditions this codebase can actually observe locally:
 *
 * 1. No fiscal document is mid-submission (`fiscal_documents.status = 'pending'`
 *    — see fiscalization.service.ts's doc comment: retrying/interrupting a
 *    'pending' submission risks a second real fiscal invoice for the same
 *    sale, which is exactly the class of bug ADR-0021's Migration/Reversal
 *    section calls out as needing this plumbing before the gate could be
 *    real). A service restart mid-submission is the concrete danger an
 *    update's `serviceController.restart()` (step 7/9) would cause.
 * 2. Free disk space on the installs volume is above a configured floor
 *    (default 500 MB) — a conservative fixed threshold rather than a true
 *    "2x bundle size" check, since `PreconditionGate.canProceed()` is called
 *    before the manifest (and therefore the bundle size) is known for the
 *    FIRST check in `UpdateManagerService.checkForUpdate()`; the SECOND
 *    check (right before install) happens after the bundle is already
 *    downloaded, at which point the real size is on disk and this same
 *    floor still applies as a sane minimum headroom check.
 *
 * NOT covered (documented, not silently missing): payment-terminal
 * in-flight state and the maintenance-window/manual-approve override the
 * ADR also describes — this codebase has no local table tracking
 * "a card-terminal transaction is currently awaiting a response" to query,
 * and maintenance-window scheduling is a separate, not-yet-built config
 * surface. A future pass that adds either should extend this gate, not
 * replace it.
 */
export class ReconciliationPreconditionGate implements PreconditionGate {
  constructor(
    private readonly db: Database.Database,
    private readonly installsRoot: string,
    private readonly minFreeBytes: number = 500 * 1024 * 1024
  ) {}

  async canProceed(): Promise<{ allowed: boolean; reason?: string }> {
    const pendingFiscal = this.countPendingFiscalDocuments();
    if (pendingFiscal > 0) {
      return {
        allowed: false,
        reason: `${pendingFiscal} fiscal document(s) mid-submission — refusing to restart the service until they resolve`,
      };
    }

    const free = this.freeDiskBytes();
    if (free !== null && free < this.minFreeBytes) {
      return {
        allowed: false,
        reason: `only ${Math.round(free / (1024 * 1024))} MB free, below the ${Math.round(this.minFreeBytes / (1024 * 1024))} MB floor`,
      };
    }

    return { allowed: true };
  }

  private countPendingFiscalDocuments(): number {
    try {
      const row = this.db
        .prepare(`SELECT count(*) AS n FROM fiscal_documents WHERE status = 'pending'`)
        .get() as { n: number } | undefined;
      return row?.n ?? 0;
    } catch {
      // Table absent (fiscalization module disabled/never initialized on this
      // Gateway) is a legitimate "nothing pending" state, not an error to
      // fail the gate open OR closed over — treat as zero.
      return 0;
    }
  }

  private freeDiskBytes(): number | null {
    try {
      const stats = statfsSync(this.installsRoot);
      return stats.bavail * stats.bsize;
    } catch {
      // Path may not exist yet (first-ever install) or statfs may be
      // unsupported on this platform/Node version — do not block an update
      // on a check that could not run; the disk will still fail loudly at
      // actual write time if it's really full.
      return null;
    }
  }
}
