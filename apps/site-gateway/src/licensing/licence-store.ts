import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  EMPTY_MEMORY,
  type KeySet,
  type LicenseEnvelope,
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
  memory: string | null;
  revoked_at: string | null;
  activation_error: string | null;
  last_refresh_at: string | null;
  last_refresh_error: string | null;
  last_contact_at: string | null;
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

  getEnvelope(): LicenseEnvelope | null {
    const raw = this.row().envelope;
    return raw ? (JSON.parse(raw) as LicenseEnvelope) : null;
  }

  getKeySet(): KeySet | null {
    const raw = this.row().key_set;
    return raw ? (JSON.parse(raw) as KeySet) : null;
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

  saveMemory(memory: VerifierMemory): void {
    this.update({ memory: JSON.stringify(memory) });
  }

  /**
   * Raises (never lowers) lastServerTime with a time Centralni admin vouched for. The SDK only
   * reads this field; writing it is the transport's job (SPEC 6, memory update).
   */
  raiseLastServerTime(serverTime: string): void {
    const memory = this.getMemory();
    const current = memory.lastServerTime ? Date.parse(memory.lastServerTime) : -Infinity;
    if (!(Date.parse(serverTime) > current)) return;
    this.saveMemory({ ...memory, lastServerTime: serverTime });
  }

  getRecord(): LicenceRecord {
    const row = this.row();
    return {
      installationId: row.installation_id,
      envelope: row.envelope ? (JSON.parse(row.envelope) as LicenseEnvelope) : null,
      keySet: row.key_set ? (JSON.parse(row.key_set) as KeySet) : null,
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
   * revocation -- it is a different installation.
   */
  saveActivation(input: {
    installationId: string;
    /** Null when the licence from activation failed verification (the id must still be kept). */
    envelope: LicenseEnvelope | null;
    keySet: KeySet;
    memory: VerifierMemory;
    at: string;
  }): void {
    this.db.transaction(() => {
      this.update({
        installation_id: input.installationId,
        envelope: input.envelope ? JSON.stringify(input.envelope) : null,
        key_set: JSON.stringify(input.keySet),
        memory: JSON.stringify(input.memory),
        revoked_at: null,
        activation_error: null,
        last_refresh_at: input.at,
        last_refresh_error: null,
        last_contact_at: input.at,
      });
    })();
  }

  saveLicence(envelope: LicenseEnvelope, memory: VerifierMemory): void {
    this.update({ envelope: JSON.stringify(envelope), memory: JSON.stringify(memory) });
  }

  saveKeySet(keySet: KeySet): void {
    this.update({ key_set: JSON.stringify(keySet) });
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
    const parsed = JSON.parse(raw) as Partial<InstallationSecret>;
    if (typeof parsed.privateKey !== 'string' || typeof parsed.publicKey !== 'string') {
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
