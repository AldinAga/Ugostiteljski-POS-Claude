import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Exported so restore.ts can refuse a backup written by a newer gateway than this one. */
export const SCHEMA_VERSION = 36;

/**
 * Add a column to an existing table if it isn't already there.
 * CREATE TABLE IF NOT EXISTS (used for schema.sql) is a no-op against tables that
 * already exist, so columns added to already-shipped tables (outbox, inbox) need an
 * explicit, idempotent ALTER TABLE step here instead.
 */
function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  ddl: string
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/** Per-version ALTER TABLE steps for tables that pre-date the target version. */
function applyAlterSteps(db: Database.Database, fromVersion: number): void {
  if (fromVersion > 0 && fromVersion < 4) {
    // v3 -> v4: real outbox delivery backoff + inbox revision/retry tracking.
    addColumnIfMissing(db, 'outbox', 'next_attempt_at', 'next_attempt_at TEXT');
    addColumnIfMissing(db, 'outbox', 'last_attempt_at', 'last_attempt_at TEXT');
    addColumnIfMissing(db, 'inbox', 'revision', 'revision INTEGER');
    addColumnIfMissing(db, 'inbox', 'retry_count', 'retry_count INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'inbox', 'last_error', 'last_error TEXT');
  }

  if (fromVersion > 0 && fromVersion < 6 && tableExistsSync(db, 'fiscal_profiles')) {
    // v5 -> v6: fiscal_profiles.api_key (raw secret) -> api_key_ref (env var name only) --
    // Phase 5 spec §49-51 "Bez raw secret vrednosti u business bazi" -- plus
    // fiscal_compliance_mode (§6/16/86/113/147-148) for fail-closed checkout.
    const columns = db.prepare(`PRAGMA table_info(fiscal_profiles)`).all() as Array<{
      name: string;
    }>;
    const hasOldApiKey = columns.some((c) => c.name === 'api_key');
    const hasNewApiKeyRef = columns.some((c) => c.name === 'api_key_ref');
    if (hasOldApiKey && !hasNewApiKeyRef) {
      // Never carry the old raw value forward -- rename the column shape only, drop the data.
      // Any pre-existing 'http' profile will need its api_key_ref re-registered explicitly.
      db.exec(`ALTER TABLE fiscal_profiles RENAME COLUMN api_key TO api_key_ref`);
      db.exec(`UPDATE fiscal_profiles SET api_key_ref = NULL`);
    } else {
      addColumnIfMissing(db, 'fiscal_profiles', 'api_key_ref', 'api_key_ref TEXT');
    }
    addColumnIfMissing(
      db,
      'fiscal_profiles',
      'fiscal_compliance_mode',
      `fiscal_compliance_mode TEXT NOT NULL DEFAULT 'optional'`
    );
  }

  if (fromVersion > 0 && fromVersion < 10 && tableExistsSync(db, 'fiscal_documents')) {
    // v9 -> v10: persist the caller's IssueInput (items/payments/cashier) on the document so a
    // retry after a process restart rebuilds the real PFR request instead of fabricating a
    // single synthetic line item with a hardcoded 'Cash' payment type. Pre-existing rows keep
    // request_payload NULL -- those now fail loudly (FISCAL_REQUEST_PAYLOAD_UNAVAILABLE)
    // rather than silently submitting invented data to the tax authority.
    addColumnIfMissing(db, 'fiscal_documents', 'request_payload', 'request_payload TEXT');
  }

  if (fromVersion > 0 && fromVersion < 11) {
    // v10 -> v11: INBOUND device authentication + fail-closed fiscal compliance.
    //
    // (a) `device` becomes the Gateway's inbound auth authority: credential digest, tenant /
    //     location binding and a revocable status. Pre-v11 rows keep credential_hash NULL and
    //     therefore CANNOT authenticate -- deliberate. No credential was ever issued to those
    //     terminals (the redeem route did not mint one), so there is nothing to grandfather;
    //     every already-paired POS/KDS must re-pair to obtain one. Backfilling a placeholder
    //     digest, or letting NULL mean "allowed", would just be the pre-v11 hole with extra
    //     steps.
    if (tableExistsSync(db, 'device')) {
      addColumnIfMissing(db, 'device', 'credential_hash', 'credential_hash TEXT');
      addColumnIfMissing(db, 'device', 'tenant_id', 'tenant_id TEXT');
      addColumnIfMissing(db, 'device', 'location_id', 'location_id TEXT');
      addColumnIfMissing(db, 'device', 'status', `status TEXT NOT NULL DEFAULT 'active'`);
      addColumnIfMissing(db, 'device', 'revoked_at', 'revoked_at TEXT');
    }

    // (b) fiscal_compliance_mode default flips 'optional' -> 'required' (see schema.sql). The
    //     column default only governs NEW rows, so existing rows are rewritten too: every
    //     stored 'optional' value on a deployed gateway was produced by the old silent default
    //     via an UNAUTHENTICATED POST /fiscal/profiles, so none of them represents a trusted,
    //     deliberate operator choice worth preserving. A location that genuinely wants
    //     'optional' re-registers its profile through the now-authenticated route.
    //     'disabled' is left alone: it is never a silent default, it can only have been set
    //     explicitly, and rewriting it would start failing checkout at a location that does
    //     not fiscalize at all.
    if (tableExistsSync(db, 'fiscal_profiles')) {
      const changed = db
        .prepare(
          `UPDATE fiscal_profiles SET fiscal_compliance_mode = 'required', updated_at = datetime('now')
           WHERE fiscal_compliance_mode = 'optional'`
        )
        .run().changes;
      if (changed > 0) {
        console.warn(
          `[migrate v11] Re-set fiscal_compliance_mode 'optional' -> 'required' on ${changed} fiscal profile(s). ` +
            `Checkout now BLOCKS at these locations on a terminal fiscal failure. ` +
            `Re-register the profile via POST /fiscal/profiles (now authenticated) to opt back down.`
        );
      }
    }
  }

  if (fromVersion > 0 && fromVersion < 12 && tableExistsSync(db, 'local_order_items')) {
    // v11 -> v12: POS modifiers and kitchen notes travel through the local-first add-item path
    // (docs/superpowers/specs/2026-09-25-pos-modifiers-and-notes-design.md). Existing items had
    // none, so '[]' is their true value, not a placeholder.
    addColumnIfMissing(
      db,
      'local_order_items',
      'modifiers_json',
      `modifiers_json TEXT NOT NULL DEFAULT '[]'`
    );
    addColumnIfMissing(db, 'local_order_items', 'note', 'note TEXT');
  }

  if (fromVersion > 0 && fromVersion < 13) {
    // v12 -> v13: card + split bill (.superpowers/sdd/2026-09-29-card-and-split-payment spec).
    // Several payments per order need a void state and the order a closed marker. Every existing
    // payment was a completed cash capture, so 'captured' is its true value.
    if (tableExistsSync(db, 'local_payments')) {
      addColumnIfMissing(db, 'local_payments', 'status', `status TEXT NOT NULL DEFAULT 'captured'`);
      addColumnIfMissing(db, 'local_payments', 'voided_at', 'voided_at TEXT');
      addColumnIfMissing(db, 'local_payments', 'void_reason', 'void_reason TEXT');
    }
    if (tableExistsSync(db, 'local_orders')) {
      addColumnIfMissing(db, 'local_orders', 'closed_at', 'closed_at TEXT');
    }
  }

  if (fromVersion > 0 && fromVersion < 14 && tableExistsSync(db, 'outbox')) {
    // v13 -> v14: the outbox stops giving up after a fixed number of attempts. Transient
    // failures retry forever; only cloud refusals count toward dead-lettering. Rows the old
    // 8-attempt budget stranded get 0 / NULL here, so they simply resume retrying — they were
    // never refused, only unlucky with the WAN.
    addColumnIfMissing(
      db,
      'outbox',
      'rejection_count',
      'rejection_count INTEGER NOT NULL DEFAULT 0'
    );
    addColumnIfMissing(db, 'outbox', 'dead_lettered_at', 'dead_lettered_at TEXT');
  }

  if (fromVersion > 0 && fromVersion < 15) {
    // v14 -> v15: a bill opened in the cloud (QR guest order) can be adopted by the till. Every
    // existing order and payment was created on this gateway, so "not adopted" is their true
    // value. Payments the cloud had captured before adoption are mirrored as adopted payment
    // rows (never synced back), so the fiscal receipt lists every tender.
    if (tableExistsSync(db, 'local_orders')) {
      addColumnIfMissing(db, 'local_orders', 'adopted_at', 'adopted_at TEXT');
    }
    if (tableExistsSync(db, 'local_payments')) {
      addColumnIfMissing(db, 'local_payments', 'adopted', 'adopted INTEGER NOT NULL DEFAULT 0');
    }
  }

  // v15 -> v16: stale_at (set when the cloud reports a still-open local bill finished). It shipped
  // inside an earlier build's v15 step, so a gateway that already ran THAT v15 never got it and
  // its table lookup failed on "no such column" (review N3). Its own version step, and added
  // unconditionally (addColumnIfMissing is idempotent) for any database below 16 -- whichever
  // v15 it ran. Never set on existing rows: nothing has asked the cloud about them yet.
  if (fromVersion > 0 && fromVersion < 16 && tableExistsSync(db, 'local_orders')) {
    addColumnIfMissing(db, 'local_orders', 'stale_at', 'stale_at TEXT');
  }

  // v16 -> v17: the licence comes from Centralni admin (installation_licence, created by
  // schema.sql). cloud-api's entitlement snapshots are a retired format no code reads any more,
  // so the cache is dropped rather than migrated: POS is not in production and the phase-2
  // spec keeps no compatibility with old gateways. Its rows could never verify against the new
  // key set anyway, so carrying them would only look like a licence that isn't one.
  if (fromVersion > 0 && fromVersion < 17) {
    db.exec('DROP TABLE IF EXISTS entitlement_cache');
  }

  // v17 -> v18: terminals can be claimed at the cloud (the gateway redeems a code there and
  // stores the terminal under the cloud's id). Every row that exists was minted by this gateway's
  // own pairing code, so 'local' is its true origin (the column default) and it has no cloud id:
  // nothing is guessed, and the cloud proxy refuses such a terminal honestly instead of
  // forwarding its local id, which the cloud does not know.
  if (fromVersion > 0 && fromVersion < 18 && tableExistsSync(db, 'device')) {
    addColumnIfMissing(db, 'device', 'device_type', 'device_type TEXT');
    addColumnIfMissing(db, 'device', 'origin', `origin TEXT NOT NULL DEFAULT 'local'`);
    addColumnIfMissing(db, 'device', 'cloud_device_id', 'cloud_device_id TEXT');
    addColumnIfMissing(db, 'device', 'last_seen_at', 'last_seen_at TEXT');
    addColumnIfMissing(db, 'device', 'app_version', 'app_version TEXT');
  }

  // v18 -> v19: a terminal can adopt itself after the gateway's LAN address changes (DHCP). The
  // locator token was never stored before, so existing rows keep NULL and cannot adopt: such a
  // terminal asks for a code after an address change, exactly as before. Nothing is guessed.
  if (fromVersion > 0 && fromVersion < 19 && tableExistsSync(db, 'device')) {
    addColumnIfMissing(db, 'device', 'locator_hash', 'locator_hash TEXT');
    addColumnIfMissing(db, 'device', 'kitchen_station_id', 'kitchen_station_id TEXT');
  }

  // v19 -> v20: pairing_request (a new terminal asks to be approved) is a new table, created by
  // schema.sql's CREATE TABLE IF NOT EXISTS. No existing table changes, so there is no ALTER step.

  // v20 -> v21: a request a till approved locally may still be pending in the cloud, and the relay
  // owes the cloud a withdraw for it. Existing rows owe nothing (0): no till could approve before
  // v21. A database older than v20 has no table yet; schema.sql creates it with the column.
  if (fromVersion > 0 && fromVersion < 21 && tableExistsSync(db, 'pairing_request')) {
    addColumnIfMissing(
      db,
      'pairing_request',
      'withdraw_owed',
      'withdraw_owed INTEGER NOT NULL DEFAULT 0'
    );
  }

  // v21 -> v22: a terminal a manager approves on a till records who approved it, for the cloud's
  // audit log. Existing rows keep NULL: nobody recorded the approver before v22, and inventing one
  // would be a false audit entry. pairing_unapplied_owed is a new table (schema.sql creates it).
  if (fromVersion > 0 && fromVersion < 22 && tableExistsSync(db, 'device')) {
    addColumnIfMissing(db, 'device', 'approved_by_employee_id', 'approved_by_employee_id TEXT');
  }

  // v22 -> v23: fiscal storno/copy record the asserted employee, and a terminally failed Refund
  // stops holding the once-per-order slot. The index predicate changed, so the old index is
  // dropped here and schema.sql (run right after) recreates it. Old rows keep NULL employee.
  if (fromVersion > 0 && fromVersion < 23 && tableExistsSync(db, 'fiscal_documents')) {
    addColumnIfMissing(db, 'fiscal_documents', 'employee_id', 'employee_id TEXT');
    addColumnIfMissing(db, 'fiscal_documents', 'employee_assertion', 'employee_assertion TEXT');
    db.exec('DROP INDEX IF EXISTS idx_fiscal_documents_original_unique');
  }

  // v24 -> v25: the document carries its payment types so the till can offer a cash payout only
  // for a cash sale. Existing rows keep NULL = unknown tender (never guessed).
  if (fromVersion > 0 && fromVersion < 25 && tableExistsSync(db, 'fiscal_documents')) {
    addColumnIfMissing(db, 'fiscal_documents', 'payments', 'payments TEXT');
  }

  // v25 -> v26: supervisor approval of a storno. The threshold defaults to 0 on every existing
  // profile, i.e. approval is required for every storno until the owner sets one. Old documents
  // keep NULL approver: nobody approved them and none is invented.
  if (fromVersion > 0 && fromVersion < 26) {
    if (tableExistsSync(db, 'fiscal_profiles')) {
      addColumnIfMissing(
        db,
        'fiscal_profiles',
        'storno_approval_threshold_minor',
        'storno_approval_threshold_minor INTEGER NOT NULL DEFAULT 0'
      );
    }
    if (tableExistsSync(db, 'fiscal_documents')) {
      addColumnIfMissing(
        db,
        'fiscal_documents',
        'approved_by_employee_id',
        'approved_by_employee_id TEXT'
      );
      addColumnIfMissing(db, 'fiscal_documents', 'approval_assertion', 'approval_assertion TEXT');
    }
  }

  // v27 -> v28: B3 skeleton. split_index defaults to 0 on every existing row, so the widened
  // once-per-order index (recreated by schema.sql right after, hence the DROP) keeps rejecting
  // exactly the duplicates it rejects today.
  if (fromVersion > 0 && fromVersion < 28 && tableExistsSync(db, 'fiscal_documents')) {
    addColumnIfMissing(
      db,
      'fiscal_documents',
      'split_index',
      'split_index INTEGER NOT NULL DEFAULT 0'
    );
    db.exec('DROP INDEX IF EXISTS idx_fiscal_documents_original_unique');
  }

  // v28 -> v29: local_kds_items and kds_bump_log are new tables (schema.sql creates them with
  // IF NOT EXISTS), so no existing table changes and there is no ALTER step. A kitchen item that
  // was sent before this version simply has no row: it is not on the local board until the next
  // send, which is the honest answer, since its kitchen state was never recorded here.

  // v29 -> v30: kds_cloud_mirror_state/_orders/_items are new tables (schema.sql creates them with
  // IF NOT EXISTS), so no existing table changes and there is no ALTER step. Until the cloud has
  // answered a board once after the upgrade the mirror is empty, which the local board reports as
  // `mirrorEmpty` rather than as "no orders".

  // v30 -> v31: kds_cloud_mirror_stations is a new table (schema.sql creates it with IF NOT EXISTS),
  // so there is no ALTER step. Until the cloud has answered a station list once after the upgrade
  // the cache is empty and the local station list says so (503) instead of inventing stations.

  // v32 -> v33: fiscal_resends is a new table (schema.sql creates it with IF NOT EXISTS), so there
  // is no ALTER step; a database already at v32 gets it because the bump re-runs schema.sql. A receipt resent before this version has no record, and none is invented.

  // v33 -> v34: fiscal_profile_changes is a new table (schema.sql creates it with IF NOT EXISTS), so
  // there is no ALTER step. A profile changed before this version has no record, and none is invented.

  // v34 -> v35: fiscal / non-fiscal receipt choice and the per-location training mode.
  // receipt_kind says what a closed bill or a fiscal document IS: 'fiscal' (a real receipt),
  // 'training' (a marked test document, never sent to a real PFR) or 'non_fiscal' (a bill closed
  // with a slip, nothing fiscalised). Every document and bill that exists was made before the
  // choice existed and went down the fiscal path, so 'fiscal' is its true value; a closed bill
  // keeps NULL (it carries a kind only when it was closed through the choice). The three audit and
  // state tables are new (schema.sql creates them with IF NOT EXISTS).
  if (fromVersion > 0 && fromVersion < 35) {
    if (tableExistsSync(db, 'fiscal_documents')) {
      addColumnIfMissing(
        db,
        'fiscal_documents',
        'receipt_kind',
        `receipt_kind TEXT NOT NULL DEFAULT 'fiscal'`
      );
    }
    if (tableExistsSync(db, 'local_orders')) {
      addColumnIfMissing(db, 'local_orders', 'receipt_kind', 'receipt_kind TEXT');
    }
  }

  // v35 -> v36: the once-per-order index now includes receipt_kind. A training document made while
  // the bill was still open must not hold the slot of the real receipt of the same bill (it was
  // swallowing it: the second POST returned the old MOCK document and the real PFR was never
  // called). Every existing row has one kind per order, so no existing row can now collide. The
  // predicate changed, so the old index is dropped here and schema.sql recreates it right after.
  if (fromVersion > 0 && fromVersion < 36 && tableExistsSync(db, 'fiscal_documents')) {
    db.exec('DROP INDEX IF EXISTS idx_fiscal_documents_original_unique');
  }
}

function tableExistsSync(db: Database.Database, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return !!row;
}

export function runMigrations(db: Database.Database): void {
  // Check if schema_version table exists
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
    .get();

  // MAX(version) defensively: a gateway that already hit the INSERT OR REPLACE bug below (fixed
  // here, but pre-existing databases may already carry two rows since `version` is the table's
  // own PRIMARY KEY, so replacing 11 with 12 inserted a second row instead of overwriting the
  // first) must still read its true, highest-reached version rather than an arbitrary row.
  const currentVersion = tableExists
    ? (
        db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as
          { version: number | null } | undefined
      )?.version || 0
    : 0;

  // Self-heal a database that already carries the pre-fix double-row state (see the comment on
  // the DELETE below) even when it's already at SCHEMA_VERSION and the `if` below never runs --
  // otherwise a gateway that hit the bug once stays multi-row forever.
  if (tableExists) {
    const rowCount = (db.prepare('SELECT COUNT(*) AS c FROM schema_version').get() as { c: number })
      .c;
    if (rowCount > 1) {
      db.transaction(() => {
        db.exec('DELETE FROM schema_version');
        db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(currentVersion);
      })();
    }
  }

  if (currentVersion < SCHEMA_VERSION) {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');

    // Strip SQL line comments first — a `--` comment can contain a literal
    // semicolon (e.g. prose referencing "tables; CREATE TABLE..."), which
    // would otherwise fracture a naive split(';') into invalid fragments.
    const schemaWithoutComments = schema
      .split('\n')
      .map((line) => {
        const idx = line.indexOf('--');
        return idx === -1 ? line : line.slice(0, idx);
      })
      .join('\n');

    const statements = schemaWithoutComments
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    db.transaction(() => {
      applyAlterSteps(db, currentVersion);

      for (const statement of statements) {
        db.exec(statement + ';');
      }

      // Update schema version. `version` is schema_version's own PRIMARY KEY, so INSERT OR
      // REPLACE only overwrites a row whose version already equals SCHEMA_VERSION -- bumping
      // from e.g. 11 to 12 does NOT replace the old row, it inserts a second one. That left a
      // gateway with two rows (11 and 12) whose unordered SELECT could read back 11 forever,
      // re-running every ALTER step and the full schema.sql on every single boot. Collapse to
      // exactly one row on every migration instead of relying on REPLACE's per-key semantics.
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
    })();

    console.log(`Migrated database from version ${currentVersion} to ${SCHEMA_VERSION}`);
  }
}
