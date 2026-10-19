import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { legalEntities, locations } from '../../database/schema';
import { OnboardingService } from './onboarding.service';

export type CreateLocationInput =
  { name: string; address?: string } | { useExistingLocationId: string };

export interface CreateLocationResult {
  locationId: string;
  /** False when the step was already settled, or when an existing location was adopted. */
  created: boolean;
}

export interface LocationPrefill {
  name: string | null;
  address: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The individual first-run wizard steps. Each one claims its row in `onboarding_steps` first, in
 * the same transaction as its side effect, so a repeated or concurrent call can never repeat the
 * effect and a failed effect can never leave the step marked done.
 */
@Injectable()
export class FirstRunStepsService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly onboarding: OnboardingService
  ) {}

  /** Name and street of the tenant's default legal entity, so the wizard can pre-fill the form. */
  async prefill(tenantId: string): Promise<LocationPrefill> {
    const entity = await this.defaultLegalEntity(this.db, tenantId);
    if (!entity) return { name: null, address: null };
    const street = (entity.address as Record<string, unknown> | null)?.street;
    return {
      name: entity.name ?? null,
      address: typeof street === 'string' && street.trim() ? street : null,
    };
  }

  async createLocation(
    tenantId: string,
    input: CreateLocationInput
  ): Promise<CreateLocationResult> {
    // Shape is validated before a transaction opens: a refused input must cost nothing.
    // `!= null`, not `in`: a validated DTO instance may carry the key as undefined.
    const existingId: unknown = (input as any)?.useExistingLocationId ?? null;
    const name = typeof (input as any)?.name === 'string' ? (input as any).name.trim() : '';
    if (existingId !== null) {
      if (typeof existingId !== 'string' || !UUID_RE.test(existingId)) {
        throw new BadRequestException('Neispravan identifikator lokala.');
      }
    } else if (!name) {
      throw new BadRequestException('Unesite naziv lokala.');
    }
    const street = typeof (input as any)?.address === 'string' ? (input as any).address.trim() : '';

    try {
      return await this.runCreateLocation(tenantId, existingId as string | null, name, street);
    } catch (err) {
      // Outside the transaction on purpose: a unique violation aborts it, so only after the
      // rollback is it safe to answer. drizzle may wrap the driver error in `cause`.
      const code = (err as any)?.code ?? (err as any)?.cause?.code;
      if (code === '23505') {
        throw new ConflictException('Lokal je upravo napravljen drugim putem. Pokušajte ponovo.');
      }
      throw err;
    }
  }

  private runCreateLocation(
    tenantId: string,
    existingId: string | null,
    name: string,
    street: string
  ): Promise<CreateLocationResult> {
    return this.db.transaction(async (tx: any): Promise<CreateLocationResult> => {
      // Adoption is checked against the AUTHENTICATED tenant. The id comes from the client and is
      // not authorisation; another tenant's id looks exactly like a missing one.
      let adoptedId: string | null = null;
      if (existingId !== null) {
        const [own] = await tx
          .select({ id: locations.id })
          .from(locations)
          .where(
            and(
              eq(locations.id, existingId),
              eq(locations.tenantId, tenantId),
              eq(locations.isActive, true)
            )
          )
          .limit(1);
        if (!own) throw new NotFoundException('Lokal nije pronađen.');
        adoptedId = own.id;
      }

      // The uuid is chosen up front and handed to the claim as result_ref, so the claim and the
      // reference are one statement. If the claim loses, nothing below runs.
      const locationId: string = adoptedId ?? crypto.randomUUID();
      const won = await this.onboarding.claimStep(tx, tenantId, 'location', 'done', locationId);
      if (!won) {
        // Already settled by an earlier or concurrent call: report what that call produced.
        const stored = await this.storedLocationId(tx, tenantId);
        if (!stored) {
          throw new ConflictException('Korak "Lokal" je već obrađen, ali lokal nije pronađen.');
        }
        return { locationId: stored, created: false };
      }
      if (adoptedId) return { locationId: adoptedId, created: false };

      const entity = await this.defaultLegalEntity(tx, tenantId);
      if (!entity) {
        // Throwing rolls the claim back with it, so the step stays pending instead of "done".
        throw new ConflictException(
          'Za ovaj nalog nije podešeno pravno lice. Obratite se podršci da ga dodaju.'
        );
      }

      await tx.insert(locations).values({
        id: locationId,
        tenantId,
        legalEntityId: entity.id,
        name,
        code: await this.freeCode(tx, tenantId),
        address: street ? { street } : {},
      });
      return { locationId, created: true };
    });
  }

  /** `result_ref` of this tenant's claimed location step, read inside the claiming transaction. */
  private async storedLocationId(tx: any, tenantId: string): Promise<string | null> {
    const progress = await this.onboarding.getProgress(tenantId, tx);
    return progress.locationId;
  }

  /**
   * Default legal entity, or the oldest one when none is flagged default, so a tenant created
   * without the flag is not locked out of the wizard.
   */
  private async defaultLegalEntity(exec: any, tenantId: string) {
    const rows = await exec
      .select()
      .from(legalEntities)
      .where(eq(legalEntities.tenantId, tenantId))
      .orderBy(asc(legalEntities.createdAt));
    return rows.find((r: any) => r.isDefault) ?? rows[0] ?? null;
  }

  /** 'L1' unless taken (a tenant that already had locations before the wizard): then L2, L3 ... */
  private async freeCode(tx: any, tenantId: string): Promise<string> {
    const rows: Array<{ code: string }> = await tx
      .select({ code: locations.code })
      .from(locations)
      .where(eq(locations.tenantId, tenantId));
    const taken = new Set(rows.map((r) => r.code));
    let n = 1;
    while (taken.has(`L${n}`)) n++;
    return `L${n}`;
  }
}
