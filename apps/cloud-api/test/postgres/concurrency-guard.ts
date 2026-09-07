import { isPgliteTier } from './db';

/**
 * Call this in the `beforeAll` of any spec that proves single-winner behaviour
 * under concurrency — `PaymentService.closeCashSession`,
 * `DeviceService.redeemPairingCode`, `KdsService.getBoard`.
 *
 * WHY A THROWING GUARD AND NOT A COMMENT:
 *
 * PGlite cannot support such a test, and — this is the part that matters — it
 * does not fail in a way that says so. Measured on this machine before this
 * guard was written:
 *
 *   - opening a SECOND PGlite instance on the same data directory SUCCEEDS;
 *   - that second instance CAN READ rows the first one wrote;
 *   - the first instance NEVER SEES rows the second one writes.
 *
 * They are not one database with two connections. The second opens a snapshot,
 * and from there the writes diverge in silence. Two callers racing for a
 * conditional UPDATE would therefore both observe themselves winning, and the
 * spec would pass or fail for reasons that have nothing to do with the guard
 * under test.
 *
 * That is worse than having no test: it looks like coverage, it goes green,
 * and the TOCTOU bug it claims to prevent ships anyway. A comment asking
 * people not to do this would be read once and then not survive the next
 * person adding a spec beside the others.
 */
export function requireRealConcurrency(): void {
  if (isPgliteTier()) {
    throw new Error(
      'This spec proves single-winner behaviour under concurrency and cannot run on the ' +
        'single-connection PGlite tier — two instances diverge silently instead of contending, ' +
        'so both callers would appear to win. Run it against a real server: set DATABASE_URL, ' +
        'or let CI run it.'
    );
  }
}
