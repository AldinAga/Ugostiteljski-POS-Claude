import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  EMPTY_MEMORY,
  type KeySet,
  type LicenseEnvelope,
  type SignedKeySet,
  type VerifierMemory,
} from '@platform/licensing';

/**
 * Where the gateway keeps what makes it an installation of Centralni admin.
 *
 * Two places on purpose:
 *  - SQLite (`installation_licence`, one row): the installation id, the signed licence, the
 *    trusted key set, the verifier memory and the last refresh outcome. None of it is secret --
 *    the envelope and key set are self-authenticating -- and SnapshotWorker copies this database
 *    to a second disk, which is fine for public data.
 *  - `${DATA_DIR}/installation-key.json`, mode 0600: the installation's Ed25519 private key and
 *    an activation code still waiting to be used. These are secrets; keeping them out of the
 *    database keeps them out of every snapshot and backup of it. Only the gateway process (the
 *    user it runs as) can read the file. On Windows the mode is not enforced by Node; there the
 *    data directory's own ACL (%LOCALAPPDATA%, per user) is what protects it.
 */

export const INSTALLATION_KEY_FILENAME = 'installation-key.json';

/**
 * local_config key of the revocation-verdict counter. PUT /api/config/:key refuses it (see
 * PROTECTED_CONFIG_KEYS): a till must not be able to reset the count a revocation depends on.
 */
/** A streak of unsigned `installation_revoked` answers: first and latest answer (ms), and how many. */
export interface RevocationVerdicts {
  firstAt: number;
  lastAt: number;
  count: number;
}

export const REVOCATION_VERDICTS_KEY = 'licence_revocation_verdicts';
export const PROTECTED_CONFIG_KEYS: readonly string[] = [REVOCATION_VERDICTS_KEY];

export interface InstallationSecret {
  /** base64url raw 32-byte Ed25519 public key, as registered at activation. */
  publicKey: string;
  /** base64url raw 32-byte Ed25519 seed; what signRequest takes. */
  privateKey: string;
  /** An activation code not yet accepted by the parent (it was down). Cleared once used. */
  pendingActivationCode: string | null;
  createdAt: string;
}

export interface LicenceRecord {
  installationId: string | null;
  envelope: LicenseEnvelope | null;
  keySet: KeySet | null;
  /**
   * The stored envelope, key set or key chain is not readable JSON. Callers treat it like
   * corrupt verifier state (locked, `verifier_state_corrupt`), never as "no licence yet".
   */
  corrupt: boolean;
  revokedAt: string | null;
  activationError: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
  lastContactAt: string | null;
}

interface Row {
  installation_id: string | null;
  envelope: string | null;
  key_set: string | null;
  key_chain: string | null;
  memory: string | null;
  revoked_at: string | null;
  activation_error: string | null;
  last_refresh_at: string | null;
  last_refresh_error: string | null;
  last_contact_at: string | null;
}

const CORRUPT = Symbol('corrupt');

function parseJson<T>(raw: string | null): T | null | typeof CORRUPT {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return CORRUPT;
  }
}

function laterOf(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * Field-wise max of two verifier memories. Every field only ever moves forward (highest
 * revision, latest issue time, latest server time, local clock watermark), so whichever writer
 * was slower can never roll the guards back by saving the memory it read before someone else
 * advanced it. `highestNow` is the kit's clock watermark (0.8+): dropping it here is exactly what
 * lets a device with its clock set back revive an expired licence. Memory saved before 0.8 has
 * none; it reads as null and is written back as null.
 */
export function mergeMemory(a: VerifierMemory, b: VerifierMemory): VerifierMemory {
  // The one exception to "only forward": the kit ends the watermark when a NEWER licence (issued_at
  // above maxIssuedAt) is accepted and starts a new one from that licence's own clock reading. A
  // max here would keep a watermark a clock set ahead raised, and lock the till for good (until
  // real time caught up) even after the clock was corrected and a new licence arrived. The side
  // with the later maxIssuedAt owns the watermark; with the same maxIssuedAt it is a max.
  const issuedA = a.maxIssuedAt === null ? -Infinity : Date.parse(a.maxIssuedAt);
  const issuedB = b.maxIssuedAt === null ? -Infinity : Date.parse(b.maxIssuedAt);
  const highestNow =
    issuedB > issuedA
      ? (b.highestNow ?? null)
      : issuedA > issuedB
        ? (a.highestNow ?? null)
        : laterOf(a.highestNow ?? null, b.highestNow ?? null);
  return {
    highestRevision: Math.max(a.highestRevision, b.highestRevision),
    maxIssuedAt: laterOf(a.maxIssuedAt, b.maxIssuedAt),
    lastServerTime: laterOf(a.lastServerTime, b.lastServerTime),
    highestNow,
  };
}

export class LicenceStore {
  constructor(
    private readonly db: Database.Database,
    private readonly dataDir: string
  ) {
    this.db.prepare(`INSERT OR IGNORE INTO installation_licence (id) VALUES (1)`).run();
  }

  private row(): Row {
    return this.db.prepare(`SELECT * FROM installation_licence WHERE id = 1`).get() as Row;
  }

  private update(fields: Partial<Row>): void {
    const keys = Object.keys(fields) as Array<keyof Row>;
    if (keys.length === 0) return;
    const set = keys.map((k) => `${k} = @${k}`).join(', ');
    this.db
      .prepare(`UPDATE installation_licence SET ${set}, updated_at = datetime('now') WHERE id = 1`)
      .run(fields);
  }

  getInstallationId(): string | null {
    return this.row().installation_id;
  }

  /** Null when absent or unreadable; getRecord().corrupt tells the two apart. */
  getEnvelope(): LicenseEnvelope | null {
    const parsed = parseJson<LicenseEnvelope>(this.row().envelope);
    return parsed === CORRUPT ? null : parsed;
  }

  /** Null when absent or unreadable; getRecord().corrupt tells the two apart. */
  getKeySet(): KeySet | null {
    const parsed = parseJson<KeySet>(this.row().key_set);
    return parsed === CORRUPT ? null : parsed;
  }

  /** The signed key sets accepted after the pinned root, oldest first (replayed at startup). */
  getKeyChain(): SignedKeySet[] {
    const parsed = parseJson<SignedKeySet[]>(this.row().key_chain);
    return parsed === CORRUPT || !Array.isArray(parsed) ? [] : parsed;
  }

  /**
   * The verifier memory. Corrupt JSON throws rather than reading as empty: an empty memory would
   * silently switch the rollback and stale-revision guards off (fail open).
   */
  getMemory(): VerifierMemory {
    const raw = this.row().memory;
    if (!raw) return { ...EMPTY_MEMORY };
    return JSON.parse(raw) as VerifierMemory;
  }

  /**
   * Read, apply `fn`, write the result back: one BEGIN IMMEDIATE transaction, so the write lock
   * is taken before the read and no other writer can slip between them (a deferred transaction
   * would read first and could lose the upgrade race). The result is written as `fn` returns it,
   * not merged; a throw rolls everything back. This is the shape of the kit adapter's
   * `memoryStore.update`.
   */
  updateMemory(fn: (memory: VerifierMemory) => VerifierMemory): void {
    this.db
      .transaction(() => {
        this.update({ memory: JSON.stringify(fn(this.getMemory())) });
      })
      .immediate();
  }

  /** Merges (never lowers) into the stored memory. */
  saveMemory(memory: VerifierMemory): void {
    this.updateMemory((stored) => mergeMemory(stored, memory));
  }

  /**
   * Raises (never lowers) lastServerTime with a time Centralni admin vouched for. The SDK only
   * reads this field; writing it is the transport's job (SPEC 6, memory update).
   */
  raiseLastServerTime(serverTime: string): void {
    this.updateMemory((stored) => mergeMemory(stored, { ...stored, lastServerTime: serverTime }));
  }

  getRecord(): LicenceRecord {
    const row = this.row();
    const envelope = parseJson<LicenseEnvelope>(row.envelope);
    const keySet = parseJson<KeySet>(row.key_set);
    const chain = parseJson<SignedKeySet[]>(row.key_chain);
    return {
      installationId: row.installation_id,
      envelope: envelope === CORRUPT ? null : envelope,
      keySet: keySet === CORRUPT ? null : keySet,
      corrupt: envelope === CORRUPT || keySet === CORRUPT || chain === CORRUPT,
      revokedAt: row.revoked_at,
      activationError: row.activation_error,
      lastRefreshAt: row.last_refresh_at,
      lastRefreshError: row.last_refresh_error,
      lastContactAt: row.last_contact_at,
    };
  }

  /**
   * Everything an activation produced, in one transaction: a crash halfway must not leave an
   * installation id without its licence or the other way round. A new activation also clears a
   * revocation -- it is a different installation -- and starts a fresh memory and key chain.
   */
  saveActivation(input: {
    installationId: string;
    /** Null when the licence from activation failed verification (the id must still be kept). */
    envelope: LicenseEnvelope | null;
    keySet: KeySet;
    keyChain: SignedKeySet[];
    memory: VerifierMemory;
    at: string;
  }): void {
    this.db.transaction(() => {
      this.update({
        installation_id: input.installationId,
        envelope: input.envelope ? JSON.stringify(input.envelope) : null,
        key_set: JSON.stringify(input.keySet),
        key_chain: JSON.stringify(input.keyChain),
        memory: JSON.stringify(input.memory),
        revoked_at: null,
        activation_error: null,
        last_refresh_at: input.at,
        last_refresh_error: null,
        last_contact_at: input.at,
      });
    })();
  }

  /**
   * Stores a verified licence unless a newer one is already stored, and merges its memory.
   * Defensive on purpose: the caller verified against the memory it read, and another apply may
   * have committed a higher revision since. Returns false when the envelope was not stored.
   */
  saveLicence(envelope: LicenseEnvelope, memory: VerifierMemory): boolean {
    return this.db
      .transaction(() => {
        const current = this.getEnvelope();
        const merged = mergeMemory(this.getMemory(), memory);
        if (current && current.payload.revision > envelope.payload.revision) {
          this.update({ memory: JSON.stringify(merged) });
          return false;
        }
        this.update({ envelope: JSON.stringify(envelope), memory: JSON.stringify(merged) });
        return true;
      })
      .immediate();
  }

  /**
   * Stores a key set reached by accepting `accepted` (appended to the chain), unless the stored
   * one is already as new: two walks racing must not leave the older result.
   */
  saveKeySet(keySet: KeySet, accepted: SignedKeySet[]): void {
    this.db.transaction(() => {
      const current = this.getKeySet();
      if (current && !(Date.parse(keySet.issued_at) > Date.parse(current.issued_at))) return;
      this.update({
        key_set: JSON.stringify(keySet),
        key_chain: JSON.stringify([...this.getKeyChain(), ...accepted]),
      });
    })();
  }

  /** Startup re-validation result: the key set and chain that actually chain from the root. */
  replaceKeySet(keySet: KeySet, chain: SignedKeySet[]): void {
    this.update({ key_set: JSON.stringify(keySet), key_chain: JSON.stringify(chain) });
  }

  /**
   * Unsigned `installation_revoked` answers seen so far (when the first came, how many), kept in
   * local_config so a restart does not restart the count. Throws on a database error; the caller
   * decides what that means. An unreadable value counts as none.
   */
  getRevocationVerdicts(): RevocationVerdicts | null {
    const row = this.db
      .prepare('SELECT value FROM local_config WHERE key = ?')
      .get(REVOCATION_VERDICTS_KEY) as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as {
        firstAt?: unknown;
        lastAt?: unknown;
        count?: unknown;
      };
      if (
        typeof parsed.firstAt === 'number' &&
        Number.isFinite(parsed.firstAt) &&
        typeof parsed.count === 'number' &&
        Number.isInteger(parsed.count) &&
        parsed.count > 0
      ) {
        // A row written before `lastAt` existed counts as one whose last answer was the first.
        const lastAt =
          typeof parsed.lastAt === 'number' && Number.isFinite(parsed.lastAt)
            ? parsed.lastAt
            : parsed.firstAt;
        return { firstAt: parsed.firstAt, lastAt, count: parsed.count };
      }
    } catch {
      // fall through: a value nobody can read is no evidence
    }
    return null;
  }

  saveRevocationVerdicts(verdicts: RevocationVerdicts): void {
    this.db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(REVOCATION_VERDICTS_KEY, JSON.stringify(verdicts));
  }

  clearRevocationVerdicts(): void {
    this.db.prepare('DELETE FROM local_config WHERE key = ?').run(REVOCATION_VERDICTS_KEY);
  }

  markRevoked(at: string): void {
    this.db
      .prepare(
        `UPDATE installation_licence SET revoked_at = COALESCE(revoked_at, ?), updated_at = datetime('now')
         WHERE id = 1`
      )
      .run(at);
  }

  recordActivationError(message: string | null): void {
    this.update({ activation_error: message });
  }

  /** Outcome of a call to the parent: `error` null means it answered (contact made). */
  recordRefresh(at: string, error: string | null, contacted: boolean): void {
    this.update({
      last_refresh_at: at,
      last_refresh_error: error,
      ...(contacted ? { last_contact_at: at } : {}),
    });
  }

  // ---- secrets file ---------------------------------------------------------------------------

  secretPath(): string {
    return path.join(this.dataDir, INSTALLATION_KEY_FILENAME);
  }

  readSecret(): InstallationSecret | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.secretPath(), 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    let parsed: Partial<InstallationSecret>;
    try {
      parsed = JSON.parse(raw) as Partial<InstallationSecret>;
    } catch {
      // No cause and no parser message: a JSON error can quote the text around the fault, and
      // that text is the private key. This error ends up in logs.
      throw new Error(`${INSTALLATION_KEY_FILENAME} is unreadable (not valid JSON)`);
    }
    if (typeof parsed?.privateKey !== 'string' || typeof parsed?.publicKey !== 'string') {
      throw new Error(`${INSTALLATION_KEY_FILENAME} is missing the installation key`);
    }
    return {
      publicKey: parsed.publicKey,
      privateKey: parsed.privateKey,
      pendingActivationCode: parsed.pendingActivationCode ?? null,
      createdAt: parsed.createdAt ?? '',
    };
  }

  /**
   * Written to a 0600 temp file and renamed over the target, so a crash never leaves a
   * half-written key under the real name and the file is never readable by others, not even for
   * the instant between create and chmod.
   */
  writeSecret(secret: InstallationSecret): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const target = this.secretPath();
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(secret, null, 2), { mode: 0o600 });
    try {
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
}
