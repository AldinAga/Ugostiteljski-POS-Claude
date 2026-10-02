import { createHash, createPublicKey, verify as cryptoVerify } from 'crypto';
import type Database from 'better-sqlite3';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';

/**
 * Entitlement payload shape — must match cloud EntitlementSignerService.
 */
export interface EntitlementPayload {
  tenant_id: string;
  subscription_id: string;
  status: 'active' | 'trial' | 'suspended' | 'expired';
  revision: number;
  valid_from: string;
  valid_until: string;
  issued_at: string;
  features: string[];
  locations_limit: number | null;
  users_limit: number | null;
  module_entitlements: Array<{
    moduleId: string;
    entitled: boolean;
    features?: Record<string, boolean>;
    limits?: Record<string, number>;
  }>;
  nonce: string;
  key_id: string;
}

/** @deprecated Prefer EntitlementPayload — kept for local callers that used the old shape */
export type EntitlementSnapshot = EntitlementPayload;

export interface SignedEntitlement {
  payload: EntitlementPayload;
  signature: string;
  snapshotHash?: string;
  issuerKeyId: string;
  issuedAt?: string | Date;
  expiresAt?: string | Date;
  algorithm?: 'Ed25519';
}

export interface CloudEntitlementResponse {
  tenantId: string;
  snapshot: SignedEntitlement | null;
  locked: boolean;
  reason?: string;
}

export interface EntitlementCacheResult {
  snapshot: EntitlementPayload | null;
  snapshotHash: string;
  signature?: string;
  issuerKeyId?: string;
  isFresh: boolean;
  revision?: number;
  error?: string;
}

/**
 * Recursive key-sorted JSON canonicalization matching cloud EntitlementSignerService.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = keys.map(
    (k) => JSON.stringify(k) + ':' + canonicalize((value as Record<string, unknown>)[k])
  );
  return '{' + pairs.join(',') + '}';
}

export function computeSnapshotHash(payload: EntitlementPayload): string {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

/**
 * Verify Ed25519 signature. Public key is base64 SPKI DER (cloud format)
 * or PEM SPKI.
 */
export function verifyEd25519Signature(
  publicKeyInput: string,
  data: string,
  signatureBase64: string
): boolean {
  if (!publicKeyInput || !signatureBase64) return false;
  try {
    let publicKey;
    const trimmed = publicKeyInput.trim();
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      publicKey = createPublicKey(trimmed);
    } else {
      const keyDer = Buffer.from(trimmed, 'base64');
      publicKey = createPublicKey({
        key: keyDer,
        format: 'der',
        type: 'spki',
      });
    }
    const message = Buffer.from(data, 'utf8');
    const signature = Buffer.from(signatureBase64, 'base64');
    return cryptoVerify(null, message, publicKey, signature);
  } catch {
    return false;
  }
}

export class EntitlementCacheService {
  private db: Database.Database;
  private config: Config;
  private logger: Logger;
  private publicKey: string;
  private lastTrustedCentralTime: string | null = null;
  private lastActivatedRevision = 0;

  constructor(config: Config, db: Database.Database, logger: Logger) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.publicKey = (config.ENTITLEMENT_PUBLIC_KEY ?? '').trim();
    this.loadLocalState();
  }

  private loadLocalState(): void {
    try {
      const trusted = this.db
        .prepare(`SELECT value FROM local_config WHERE key = ?`)
        .get('last_trusted_central_time') as { value: string } | undefined;
      if (trusted?.value) {
        this.lastTrustedCentralTime = trusted.value;
      }
      const rev = this.db
        .prepare(`SELECT value FROM local_config WHERE key = ?`)
        .get('last_activated_revision') as { value: string } | undefined;
      if (rev?.value) {
        this.lastActivatedRevision = parseInt(rev.value, 10) || 0;
      }
    } catch {
      // Tables may not exist yet during early bootstrap
    }
  }

  private setLocalConfig(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(key, value);
  }

  /**
   * Raises (never lowers) the trusted-time floor with a cloud-signed timestamp seen elsewhere --
   * the issued_at of a verified employee assertion. Without it the floor moved only on an
   * entitlement fetch, so an OS clock set back could keep an expired assertion valid offline.
   */
  observeTrustedTime(at: Date): void {
    const ms = at.getTime();
    if (Number.isNaN(ms)) return;
    const current = this.lastTrustedCentralTime
      ? new Date(this.lastTrustedCentralTime).getTime()
      : Number.NEGATIVE_INFINITY;
    if (!(ms > current)) return;
    this.lastTrustedCentralTime = at.toISOString();
    this.setLocalConfig('last_trusted_central_time', this.lastTrustedCentralTime);
  }

  getLastTrustedCentralTime(): string | null {
    return this.lastTrustedCentralTime;
  }

  getLastActivatedRevision(): number {
    return this.lastActivatedRevision;
  }

  /**
   * Trusted "now" for offline expiry checks: max(local clock, last trusted central time).
   * Protects against clock rollback.
   */
  getTrustedNow(): Date {
    const local = Date.now();
    if (!this.lastTrustedCentralTime) return new Date(local);
    const trusted = new Date(this.lastTrustedCentralTime).getTime();
    if (Number.isNaN(trusted)) return new Date(local);
    // Detect significant clock rollback (> 1 hour behind last trusted)
    if (local + 60 * 60 * 1000 < trusted) {
      this.logger.warn(
        { local: new Date(local).toISOString(), trusted: this.lastTrustedCentralTime },
        'Clock rollback suspected; using last trusted central time'
      );
      return new Date(trusted);
    }
    return new Date(Math.max(local, trusted));
  }

  isClockTamperSuspected(): boolean {
    if (!this.lastTrustedCentralTime) return false;
    const local = Date.now();
    const trusted = new Date(this.lastTrustedCentralTime).getTime();
    if (Number.isNaN(trusted)) return false;
    return local + 60 * 60 * 1000 < trusted;
  }

  /**
   * Fetch the latest entitlement snapshot from the cloud API.
   * Cloud route: GET /entitlements/current/:tenantId
   */
  async fetchFromCloud(): Promise<SignedEntitlement | null> {
    if (!this.config.CLOUD_API_URL || !this.config.TENANT_ID) {
      this.logger.warn('Cloud API URL or Tenant ID not configured, skipping entitlement fetch');
      return null;
    }

    const url = `${this.config.cloudApiBaseUrl}/entitlements/current/${encodeURIComponent(this.config.TENANT_ID)}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Gateway-ID': this.config.SITE_ID ?? this.config.DEVICE_ID ?? 'unknown',
        'X-Tenant-ID': this.config.TENANT_ID,
      },
      signal: AbortSignal.timeout(10000),
    });

    if (response.status === 404) {
      this.logger.info('No entitlement snapshot found for tenant');
      return null;
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Cloud API returned ${response.status}: ${errorText}`);
    }

    // Capture server Date for trusted time
    const dateHeader = response.headers.get('date');
    if (dateHeader) {
      const serverTime = new Date(dateHeader);
      if (!Number.isNaN(serverTime.getTime())) {
        this.lastTrustedCentralTime = serverTime.toISOString();
        this.setLocalConfig('last_trusted_central_time', this.lastTrustedCentralTime);
      }
    }

    const data = (await response.json()) as CloudEntitlementResponse | SignedEntitlement;

    // Cloud controller wraps as { tenantId, snapshot, locked }
    if ('snapshot' in data && data.snapshot !== undefined) {
      if (!data.snapshot) return null;
      return this.normalizeSigned(data.snapshot);
    }

    // Direct SignedEntitlement body
    return this.normalizeSigned(data as SignedEntitlement);
  }

  private normalizeSigned(raw: SignedEntitlement | Record<string, unknown>): SignedEntitlement {
    const anyRaw = raw as Record<string, unknown>;
    // Some APIs nest payload; others may return StoredSnapshot fields at top level
    let payload = (anyRaw.payload ?? anyRaw) as EntitlementPayload;
    if (typeof payload === 'string') {
      payload = JSON.parse(payload) as EntitlementPayload;
    }
    return {
      payload,
      signature: String(anyRaw.signature ?? ''),
      snapshotHash: anyRaw.snapshotHash ? String(anyRaw.snapshotHash) : undefined,
      issuerKeyId: String(anyRaw.issuerKeyId ?? payload.key_id ?? ''),
      issuedAt: (anyRaw.issuedAt as string | Date | undefined) ?? payload.issued_at,
      expiresAt: (anyRaw.expiresAt as string | Date | undefined) ?? payload.valid_until,
      algorithm: 'Ed25519',
    };
  }

  /**
   * Verify signature + tenant + basic structural checks (not expiry — caller decides).
   */
  verifySignature(signed: SignedEntitlement): { valid: boolean; reason?: string } {
    if (!this.publicKey) {
      this.logger.warn('No entitlement public key configured, cannot verify signature');
      return { valid: false, reason: 'NO_PUBLIC_KEY' };
    }

    const payload = signed.payload;
    if (!payload || typeof payload !== 'object') {
      return { valid: false, reason: 'MISSING_PAYLOAD' };
    }

    if (this.config.TENANT_ID && payload.tenant_id && payload.tenant_id !== this.config.TENANT_ID) {
      return { valid: false, reason: 'TENANT_MISMATCH' };
    }

    const canonical = canonicalize(payload);
    const ok = verifyEd25519Signature(this.publicKey, canonical, signed.signature);
    if (!ok) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }

    if (signed.snapshotHash) {
      const expected = computeSnapshotHash(payload);
      if (signed.snapshotHash !== expected) {
        return { valid: false, reason: 'SNAPSHOT_HASH_MISMATCH' };
      }
    }

    return { valid: true };
  }

  /**
   * Store a verified entitlement snapshot in the local cache (atomic upsert).
   */
  store(signed: SignedEntitlement): void {
    const payload = signed.payload;
    const snapshotHash = signed.snapshotHash ?? computeSnapshotHash(payload);
    const now = new Date().toISOString();
    const expiresAt =
      typeof signed.expiresAt === 'string'
        ? signed.expiresAt
        : signed.expiresAt instanceof Date
          ? signed.expiresAt.toISOString()
          : payload.valid_until;
    const issuedAt =
      typeof signed.issuedAt === 'string'
        ? signed.issuedAt
        : signed.issuedAt instanceof Date
          ? signed.issuedAt.toISOString()
          : payload.issued_at;

    this.db
      .prepare(
        `INSERT INTO entitlement_cache (
           tenant_id, snapshot_hash, payload, signature, issuer_key_id,
           issued_at, expires_at, revoked_at, fetched_at, last_refresh_error
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)
         ON CONFLICT(tenant_id, snapshot_hash) DO UPDATE SET
           payload = excluded.payload,
           signature = excluded.signature,
           issuer_key_id = excluded.issuer_key_id,
           issued_at = excluded.issued_at,
           expires_at = excluded.expires_at,
           revoked_at = NULL,
           fetched_at = excluded.fetched_at,
           last_refresh_error = NULL`
      )
      .run(
        payload.tenant_id,
        snapshotHash,
        JSON.stringify(payload),
        signed.signature,
        signed.issuerKeyId || payload.key_id,
        issuedAt,
        expiresAt,
        now
      );

    if (typeof payload.revision === 'number' && payload.revision > this.lastActivatedRevision) {
      this.lastActivatedRevision = payload.revision;
      this.setLocalConfig('last_activated_revision', String(payload.revision));
    }

    this.logger.info(
      { tenantId: payload.tenant_id, snapshotHash, revision: payload.revision },
      'Entitlement snapshot cached'
    );
  }

  recordError(tenantId: string, error: string): void {
    const existing = this.db
      .prepare(
        `SELECT snapshot_hash FROM entitlement_cache
         WHERE tenant_id = ?
         ORDER BY fetched_at DESC
         LIMIT 1`
      )
      .get(tenantId) as { snapshot_hash: string } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE entitlement_cache SET last_refresh_error = ?
           WHERE tenant_id = ? AND snapshot_hash = ?`
        )
        .run(error, tenantId, existing.snapshot_hash);
    } else {
      // Persist error even without a prior snapshot for diagnostics
      this.setLocalConfig(`entitlement_last_error_${tenantId}`, error);
    }
  }

  /**
   * Get the active (non-expired, non-revoked, preferably highest revision) snapshot.
   */
  getActiveSnapshot(tenantId: string): EntitlementCacheResult {
    const trustedNow = this.getTrustedNow().toISOString();

    const rows = this.db
      .prepare(
        `SELECT * FROM entitlement_cache
         WHERE tenant_id = ?
         ORDER BY fetched_at DESC`
      )
      .all(tenantId) as Array<{
      tenant_id: string;
      snapshot_hash: string;
      payload: string;
      signature: string;
      issuer_key_id: string;
      issued_at: string;
      expires_at: string;
      revoked_at: string | null;
      fetched_at: string;
      last_refresh_error: string | null;
    }>;

    const validRows = rows
      .map((row) => {
        let snapshot: EntitlementPayload;
        try {
          snapshot = JSON.parse(row.payload) as EntitlementPayload;
        } catch {
          return null;
        }
        if (row.revoked_at && row.revoked_at <= trustedNow) return null;
        // Prefer payload.valid_until when present
        const until = snapshot.valid_until ?? row.expires_at;
        if (until <= trustedNow) return null;
        if (snapshot.status === 'expired' || snapshot.status === 'suspended') return null;
        return { row, snapshot };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => (b.snapshot.revision ?? 0) - (a.snapshot.revision ?? 0));

    if (validRows.length === 0) {
      return {
        snapshot: null,
        snapshotHash: '',
        isFresh: false,
        error: this.isClockTamperSuspected()
          ? 'CLOCK_TAMPER_SUSPECTED'
          : 'No valid entitlement snapshot',
      };
    }

    const latest = validRows[0];
    const refreshInterval = this.config.ENTITLEMENT_REFRESH_INTERVAL_MS ?? 300000;
    const isFresh = new Date(latest.row.fetched_at).getTime() > Date.now() - refreshInterval;

    return {
      snapshot: latest.snapshot,
      snapshotHash: latest.row.snapshot_hash,
      signature: latest.row.signature,
      issuerKeyId: latest.row.issuer_key_id,
      isFresh,
      revision: latest.snapshot.revision,
    };
  }

  /**
   * Refresh entitlement from cloud, verify, enforce revision monotonicity, store.
   */
  async refresh(): Promise<EntitlementCacheResult> {
    if (!this.config.TENANT_ID) {
      return { snapshot: null, snapshotHash: '', isFresh: false, error: 'No tenant ID configured' };
    }

    try {
      const signed = await this.fetchFromCloud();
      if (!signed) {
        // Fall back to cache
        const cached = this.getActiveSnapshot(this.config.TENANT_ID);
        if (cached.snapshot) {
          return { ...cached, error: cached.error ?? 'No snapshot from cloud (using cache)' };
        }
        return {
          snapshot: null,
          snapshotHash: '',
          isFresh: false,
          error: 'No snapshot from cloud',
        };
      }

      const verification = this.verifySignature(signed);
      if (!verification.valid) {
        const error = `Entitlement verification failed: ${verification.reason}`;
        this.recordError(this.config.TENANT_ID, error);
        // Keep previous good cache
        const cached = this.getActiveSnapshot(this.config.TENANT_ID);
        return {
          snapshot: cached.snapshot,
          snapshotHash: cached.snapshotHash,
          isFresh: false,
          error,
          revision: cached.revision,
        };
      }

      const rev = signed.payload.revision ?? 0;
      if (rev < this.lastActivatedRevision) {
        const error = `Stale revision ${rev} <= last activated ${this.lastActivatedRevision}`;
        this.recordError(this.config.TENANT_ID, error);
        const cached = this.getActiveSnapshot(this.config.TENANT_ID);
        return {
          snapshot: cached.snapshot,
          snapshotHash: cached.snapshotHash,
          isFresh: cached.isFresh,
          error,
          revision: cached.revision,
        };
      }

      // Reject already-expired payloads at store time
      const trustedNow = this.getTrustedNow();
      if (new Date(signed.payload.valid_until).getTime() <= trustedNow.getTime()) {
        const error = 'Entitlement expired at fetch time';
        this.recordError(this.config.TENANT_ID, error);
        this.store(signed); // still store so hard-lock can see revoked/expired state
        return {
          snapshot: null,
          snapshotHash: computeSnapshotHash(signed.payload),
          isFresh: false,
          error,
        };
      }

      this.store(signed);
      return {
        snapshot: signed.payload,
        snapshotHash: signed.snapshotHash ?? computeSnapshotHash(signed.payload),
        signature: signed.signature,
        issuerKeyId: signed.issuerKeyId,
        isFresh: true,
        revision: signed.payload.revision,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      this.recordError(this.config.TENANT_ID, errorMsg);
      const cached = this.getActiveSnapshot(this.config.TENANT_ID);
      return {
        snapshot: cached.snapshot,
        snapshotHash: cached.snapshotHash,
        isFresh: false,
        error: errorMsg,
        revision: cached.revision,
      };
    }
  }

  isModuleEnabled(moduleId: string): boolean {
    if (!this.config.TENANT_ID) return false;
    const result = this.getActiveSnapshot(this.config.TENANT_ID);
    if (!result.snapshot) return false;
    const modules = result.snapshot.module_entitlements ?? [];
    const entry = modules.find((m) => m.moduleId === moduleId);
    if (entry) return entry.entitled === true;
    // Fallback: features list of module ids
    return (result.snapshot.features ?? []).includes(moduleId);
  }

  isFeatureEnabled(featureKey: string): boolean {
    if (!this.config.TENANT_ID) return false;
    const result = this.getActiveSnapshot(this.config.TENANT_ID);
    if (!result.snapshot) return false;
    if ((result.snapshot.features ?? []).includes(featureKey)) return true;
    for (const mod of result.snapshot.module_entitlements ?? []) {
      if (mod.entitled && mod.features?.[featureKey] === true) return true;
    }
    return false;
  }

  getPlanStatus(): string | null {
    if (!this.config.TENANT_ID) return null;
    const result = this.getActiveSnapshot(this.config.TENANT_ID);
    return result.snapshot?.status ?? null;
  }

  /** Alias used by older routes */
  async getPlanCode(): Promise<string | null> {
    return this.getPlanStatus();
  }
}
