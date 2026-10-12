import { Injectable, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import * as schema from '../../database/schema';
import { eq, and, desc, isNull, gt } from 'drizzle-orm';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { EntitlementSignerService } from './entitlement-signer.service';
import type { EntitlementPayload, SignedEntitlementResult } from './entitlement-signer.service';

export interface StoredSnapshot {
  id: string;
  payload: EntitlementPayload;
  signature: string;
  snapshotHash: string;
  issuerKeyId: string;
  issuedAt: Date;
  expiresAt: Date;
}

export interface VerifyResult {
  valid: boolean;
  reason?: string;
  expiresAt?: Date;
}

@Injectable()
export class EntitlementService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly ed25519: Ed25519Service,
    private readonly signer: EntitlementSignerService,
    private readonly config: ConfigService
  ) {}

  /**
   * Issue (build + sign + persist) a new entitlement snapshot for a tenant.
   */
  async issueSnapshot(
    tenantId: string,
    subscription: schema.Subscription,
    plan: schema.Plan,
    moduleEntitlements: EntitlementPayload['module_entitlements'],
    options: {
      revision: number;
      validFrom?: Date;
      validUntil?: Date;
      locationsLimit?: number | null;
      usersLimit?: number | null;
    }
  ): Promise<StoredSnapshot> {
    const privateKey = this.config.get<string>('entitlement.privateKey');
    const keyId = this.config.get<string>('entitlement.keyId');

    if (!privateKey) {
      throw new Error('Entitlement signing key not configured (ENTITLEMENT_PRIVATE_KEY)');
    }
    if (!keyId) {
      throw new Error('Entitlement key id not configured (ENTITLEMENT_KEY_ID)');
    }

    const validFrom = options.validFrom ?? subscription.currentPeriodStart ?? new Date();
    const validUntil =
      options.validUntil ??
      subscription.currentPeriodEnd ??
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const features = moduleEntitlements.filter((m) => m.entitled).map((m) => m.moduleId);

    const signed: SignedEntitlementResult = this.signer.sign(
      tenantId,
      subscription.id,
      subscription.status === 'active'
        ? 'active'
        : subscription.status === 'suspended'
          ? 'suspended'
          : 'expired',
      validFrom,
      validUntil,
      features,
      moduleEntitlements,
      {
        revision: options.revision,
        locationsLimit: options.locationsLimit ?? null,
        usersLimit: options.usersLimit ?? null,
        privateKey,
        keyId,
      }
    );

    const [record] = await this.db
      .insert(schema.entitlementSnapshots)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        subscriptionId: subscription.id,
        snapshotHash: signed.snapshotHash,
        payload: signed.payload,
        signature: signed.signature,
        issuerKeyId: signed.issuerKeyId,
        issuedAt: signed.issuedAt,
        expiresAt: signed.expiresAt,
        createdAt: new Date(),
      })
      .returning();

    return {
      id: record.id,
      payload: signed.payload,
      signature: signed.signature,
      snapshotHash: signed.snapshotHash,
      issuerKeyId: signed.issuerKeyId,
      issuedAt: signed.issuedAt,
      expiresAt: signed.expiresAt,
    };
  }

  /**
   * Verify a signed snapshot's signature against the active public keys,
   * plus expiry and revocation checks.
   */
  async verifySnapshot(snapshot: {
    payload: EntitlementPayload;
    signature: string;
  }): Promise<VerifyResult> {
    const { payload, signature } = snapshot;

    // Look up the public key by key_id
    const [keyRecord] = await this.db
      .select()
      .from(schema.entitlementPublicKeys)
      .where(
        and(
          eq(schema.entitlementPublicKeys.keyId, payload.key_id),
          eq(schema.entitlementPublicKeys.isActive, true)
        )
      )
      .limit(1);

    if (!keyRecord) {
      return { valid: false, reason: `No active public key for key_id: ${payload.key_id}` };
    }

    const canonical = this.signer.canonicalize(payload);
    const signatureValid = this.ed25519.verify(keyRecord.publicKey, canonical, signature);
    if (!signatureValid) {
      return { valid: false, reason: 'Invalid signature' };
    }

    // Expiry
    const expiresAt = new Date(payload.valid_until);
    if (expiresAt.getTime() < Date.now()) {
      return { valid: false, reason: 'Entitlement expired', expiresAt };
    }
    const validFrom = new Date(payload.valid_from);
    if (validFrom.getTime() > Date.now()) {
      return { valid: false, reason: 'Entitlement not yet valid', expiresAt };
    }

    if (payload.status !== 'active') {
      return { valid: false, reason: `Entitlement status is ${payload.status}`, expiresAt };
    }

    // Check the stored record isn't revoked (match by hash)
    const [stored] = await this.db
      .select()
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.snapshotHash, this.snapshotHashOf(payload)))
      .limit(1);

    if (stored && stored.revokedAt) {
      return { valid: false, reason: 'Entitlement revoked', expiresAt };
    }

    return { valid: true, expiresAt };
  }

  /**
   * Get the most recent non-revoked, non-expired snapshot for a tenant.
   */
  async getActiveSnapshotForTenant(tenantId: string): Promise<StoredSnapshot | null> {
    const [record] = await this.db
      .select()
      .from(schema.entitlementSnapshots)
      .where(
        and(
          eq(schema.entitlementSnapshots.tenantId, tenantId),
          isNull(schema.entitlementSnapshots.revokedAt),
          gt(schema.entitlementSnapshots.expiresAt, new Date())
        )
      )
      .orderBy(desc(schema.entitlementSnapshots.issuedAt))
      .limit(1);

    if (!record) return null;

    return {
      id: record.id,
      payload: record.payload,
      signature: record.signature,
      snapshotHash: record.snapshotHash,
      issuerKeyId: record.issuerKeyId,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * List all currently-active public keys in the trust store (key_id + public key +
   * algorithm only — never private key material, which is never stored here at all).
   *
   * This is the real distribution path for key rotation
   * (docs/architecture/entitlement-architecture.md §4, "Javni ključ se distribuira ka
   * svim Gateway-ima"): Site Gateway's EntitlementCacheService already polls this
   * cloud API on a REST-pull cadence (`fetchFromCloud()` against
   * GET /entitlements/current/:tenantId) rather than any push/inbox channel — the
   * `entitlement.revision`/`entitlement.snapshot` inbox message types exist in
   * apps/site-gateway's InboxProcessor but nothing in this codebase currently enqueues
   * into that local inbox from the network, so it is a designed-but-unwired channel.
   * `GET /entitlements/trust-keys` (below) rides the same already-working REST-pull
   * mechanism the Gateway already uses, so a gateway can rebuild its local trust store
   * on the same cadence it already refreshes entitlements — see
   * EntitlementController.listTrustKeys().
   */
  async listActivePublicKeys(): Promise<
    Array<{ keyId: string; publicKey: string; algorithm: string }>
  > {
    const rows = await this.db
      .select()
      .from(schema.entitlementPublicKeys)
      .where(eq(schema.entitlementPublicKeys.isActive, true));

    return rows.map((row: any) => ({
      keyId: row.keyId,
      publicKey: row.publicKey,
      algorithm: row.algorithm,
    }));
  }

  /**
   * Revoke a snapshot by id (used for remote control / disable modules).
   */
  /**
   * Returns the revoked snapshot's tenant, or null when no snapshot has that id,
   * so the caller can answer 404 instead of reporting a revocation that never
   * happened.
   */
  async revokeSnapshot(id: string): Promise<{ tenantId: string } | null> {
    const [row] = await this.db
      .update(schema.entitlementSnapshots)
      .set({ revokedAt: new Date() })
      .where(eq(schema.entitlementSnapshots.id, id))
      .returning({ tenantId: schema.entitlementSnapshots.tenantId });
    return row ?? null;
  }

  private snapshotHashOf(payload: EntitlementPayload): string {
    const canonical = this.signer.canonicalize(payload);
    return createHash('sha256').update(canonical).digest('hex');
  }
}
