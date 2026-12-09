import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { DeliverySecretEncryptionService } from './delivery-secret-encryption.service';
import { UpsertDeliverySettingsDto } from './delivery-settings.dto';

/** What admin-web is allowed to see back — the encrypted secret itself never leaves the
 *  server once saved, same write-only-field convention a password field uses. */
export interface DeliverySettingsView {
  id: string;
  locationId: string;
  platform: string;
  enabled: boolean;
  externalVenueId: string | null;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  updatedAt: Date;
}

@Injectable()
export class DeliverySettingsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly secretEncryption: DeliverySecretEncryptionService
  ) {}

  private toView(row: typeof schema.deliveryPlatformConfigs.$inferSelect): DeliverySettingsView {
    return {
      id: row.id,
      locationId: row.locationId,
      platform: row.platform,
      enabled: row.enabled,
      externalVenueId: row.externalVenueId,
      hasApiKey: Boolean(row.apiKeyEncrypted),
      hasWebhookSecret: Boolean(row.webhookSecretEncrypted),
      updatedAt: row.updatedAt,
    };
  }

  async list(tenantId: string): Promise<DeliverySettingsView[]> {
    const rows = await this.db
      .select()
      .from(schema.deliveryPlatformConfigs)
      .where(eq(schema.deliveryPlatformConfigs.tenantId, tenantId));
    return rows.map((row) => this.toView(row));
  }

  async upsert(data: UpsertDeliverySettingsDto, tenantId: string): Promise<DeliverySettingsView> {
    try {
      return await this.upsertUnchecked(data, tenantId);
    } catch (err) {
      // 23505 on the (platform, external_venue_id) index (migration 0050). drizzle wraps the pg error in .cause.
      const e = err as {
        code?: string;
        constraint?: string;
        cause?: { code?: string; constraint?: string };
      };
      const pg = e?.cause ?? e;
      if (
        pg?.code === '23505' &&
        pg?.constraint === 'delivery_platform_configs_platform_venue_idx'
      ) {
        // Do not say whose it is.
        throw new ConflictException('Ovaj ID objekta je već povezan sa drugim nalogom');
      }
      throw err;
    }
  }

  private async upsertUnchecked(
    data: UpsertDeliverySettingsDto,
    tenantId: string
  ): Promise<DeliverySettingsView> {
    const location = await this.db.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, data.locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new NotFoundException('Location not found');

    const [existing] = await this.db
      .select()
      .from(schema.deliveryPlatformConfigs)
      .where(
        and(
          eq(schema.deliveryPlatformConfigs.locationId, data.locationId),
          eq(schema.deliveryPlatformConfigs.platform, data.platform)
        )
      )
      .limit(1);

    // undefined = leave unchanged, '' = clear, anything else = encrypt+replace.
    const resolveSecret = (incoming: string | undefined, current: string | null) => {
      if (incoming === undefined) return current;
      if (incoming === '') return null;
      return this.secretEncryption.encrypt(incoming);
    };

    if (existing) {
      const [updated] = await this.db
        .update(schema.deliveryPlatformConfigs)
        .set({
          enabled: data.enabled ?? existing.enabled,
          externalVenueId: data.externalVenueId ?? existing.externalVenueId,
          apiKeyEncrypted: resolveSecret(data.apiKey, existing.apiKeyEncrypted),
          webhookSecretEncrypted: resolveSecret(
            data.webhookSecret,
            existing.webhookSecretEncrypted
          ),
          updatedAt: new Date(),
        })
        .where(eq(schema.deliveryPlatformConfigs.id, existing.id))
        .returning();
      return this.toView(updated);
    }

    const [created] = await this.db
      .insert(schema.deliveryPlatformConfigs)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        locationId: data.locationId,
        platform: data.platform,
        enabled: data.enabled ?? false,
        externalVenueId: data.externalVenueId,
        apiKeyEncrypted: resolveSecret(data.apiKey, null),
        webhookSecretEncrypted: resolveSecret(data.webhookSecret, null),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return this.toView(created);
  }
}
