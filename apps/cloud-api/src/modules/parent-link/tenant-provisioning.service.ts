import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { roleSpecs } from '../../database/seed-role-specs';
import { ParentLinkClient } from './parent-link.client';

/**
 * Turns a parent subscription into a restaurant. `tenants.id` IS the parent's client id (spec
 * 12), which is what makes this safe to repeat: the same feed row seen twice -- a worker
 * restarted before it saved its cursor, or two workers racing -- hits the primary key and is a
 * no-op, so there is never a second restaurant, role set or legal entity.
 */
@Injectable()
export class TenantProvisioningService {
  private readonly logger = new Logger(TenantProvisioningService.name);

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly parent: ParentLinkClient
  ) {}

  async provision(clientId: string, subscriptionId: string): Promise<'created' | 'exists'> {
    // The network call stays outside the transaction so a slow parent never holds a DB lock.
    const client = await this.parent.getClient(clientId);

    const outcome = await this.db.transaction(async (tx: any) => {
      // The INSERT itself is the guard (claim, don't check-then-write): only the caller whose
      // row came back RETURNING creates the dependants.
      const inserted = await tx
        .insert(schema.tenants)
        .values({
          id: clientId,
          name: client.name,
          slug: slugFor(client.name, clientId),
          branding: {},
          status: 'active',
        })
        .onConflictDoNothing({ target: schema.tenants.id })
        .returning({ id: schema.tenants.id });
      const created = inserted.length > 0;

      if (created) {
        await tx.insert(schema.legalEntities).values({
          tenantId: clientId,
          name: client.legalName || client.name,
          type: 'llc',
          taxId: client.pib ?? null,
          address: client.address ? { street: client.address } : {},
          contactEmail: client.email ?? null,
          isDefault: true,
        });

        // Same role definitions the seed script writes, so a provisioned restaurant and a
        // seeded one cannot drift apart.
        for (const spec of roleSpecs) {
          const roleId = randomUUID();
          const blob: Record<string, boolean> = {};
          for (const k of spec.perms) blob[k] = true;
          await tx.insert(schema.roles).values({
            id: roleId,
            tenantId: clientId,
            name: spec.name,
            description: spec.desc,
            isSystem: spec.isSystem,
            permissions: blob,
          });
          if (spec.perms.length > 0) {
            await tx
              .insert(schema.rolePermissions)
              .values(spec.perms.map((permissionKey) => ({ roleId, permissionKey })));
          }
        }
      }

      // Remember which subscription this restaurant belongs to (the owner invite is keyed by
      // it). status stays NULL until the first licence check: unknown is not licensed.
      //
      // A resubscribe gives the same client a NEW subscription id, and the owner invite is keyed
      // by that id, so keeping the first one would aim activation at a dead subscription. The
      // feed is processed in seq order and `created` is the parent's statement that this is the
      // client's current subscription, so the later row wins: the UPDATE is conditional on the
      // id actually differing (one statement inside this transaction, no read first), and it
      // touches nothing else -- status, modules and checked_at stay as the last check left them.
      await tx
        .insert(schema.tenantLicenceState)
        .values({ tenantId: clientId, subscriptionId })
        .onConflictDoUpdate({
          target: schema.tenantLicenceState.tenantId,
          set: { subscriptionId },
          setWhere: sql`${schema.tenantLicenceState.subscriptionId} <> excluded.subscription_id`,
        });

      return created ? ('created' as const) : ('exists' as const);
    });

    if (outcome === 'created') {
      this.logger.log(`Restoran ${clientId} napravljen iz pretplate ${subscriptionId}`);
    }
    return outcome;
  }
}

/** Readable, unique-enough slug: name plus the first block of the client id. */
export function slugFor(name: string, clientId: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'dj')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${base || 'restoran'}-${clientId.replace(/-/g, '').slice(0, 8)}`;
}
