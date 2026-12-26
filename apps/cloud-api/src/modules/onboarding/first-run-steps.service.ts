import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  areas,
  kitchenStations,
  legalEntities,
  locations,
  onboardingSteps,
  products,
  tables,
} from '../../database/schema';
import {
  createDemoWriteContext,
  writeDemoCatalog,
  type DemoCatalogInput,
  type DemoTx,
} from '../demo-tenant/demo-scenario.writer';
import {
  DEMO_CATEGORIES,
  DEMO_MODIFIER_GROUPS,
  DEMO_PAYMENT_METHODS,
  DEMO_PRODUCTS,
  DEMO_TAX_PROFILES,
} from '../demo-tenant/scenario/demo-menu';
import { EmployeeService } from '../auth/employee.service';
import { OnboardingService } from './onboarding.service';

export type StationCode = 'Kitchen' | 'Beverages' | 'Pastry';

export interface CreateStationsInput {
  stations: { code: StationCode; name: string }[];
}

export interface CreateStationsResult {
  /** Requested codes only. */
  stationIdsByCode: Record<string, string>;
  /** Codes this call inserted. */
  created: string[];
  /** Requested codes that already existed (incl. inactive) and were left untouched. */
  kept: string[];
}

/** The fixed station codes and their display order; the client may only rename, never add codes. */
const STATION_CATALOG: ReadonlyArray<{ code: StationCode; displayOrder: number }> = [
  { code: 'Kitchen', displayOrder: 1 },
  { code: 'Beverages', displayOrder: 2 },
  { code: 'Pastry', displayOrder: 3 },
];

export interface LoadMenuResult {
  /** True only when this call copied the sample menu. */
  copied: boolean;
  products: number;
  /** Station codes the copied products use but this location has no station for (owner removed). */
  missingStationCodes: string[];
}

/** Same names the stations step offers; used when the sample menu needs stations that were skipped. */
const DEFAULT_STATION_NAMES: Record<StationCode, string> = {
  Kitchen: 'Kuhinja',
  Beverages: 'Šank',
  Pastry: 'Poslastičarnica',
};

export interface CreateTablesResult {
  areaId: string;
  /** Tables this call inserted. */
  created: number;
  /** Requested table numbers that already existed and were left untouched. */
  kept: number;
}

const MAX_TABLES = 200;
const SALA_NAME = 'Sala';
const SALA_CODE = 'SALA';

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
    private readonly onboarding: OnboardingService,
    private readonly employees: EmployeeService
  ) {}

  /**
   * Sets the CALLER's own PIN. The employee is whoever the authenticated request is; the wizard
   * never takes an employee id from the client. The claim comes first and the PIN write runs in the
   * same transaction, so a refused PIN (taken, malformed, unknown employee) rolls the claim back
   * and leaves the step pending, and a step that is already settled writes nothing at all.
   */
  async setOwnerPin(tenantId: string, employeeId: string, pin: string): Promise<void> {
    await this.db.transaction(async (tx: any) => {
      const won = await this.onboarding.claimStep(tx, tenantId, 'owner_pin', 'done', null);
      if (!won) {
        // A PIN that is already set is changed in the staff screen, behind the manager permission
        // and its audit trail; re-running a finished wizard step must not silently replace it.
        throw new ConflictException(
          'PIN za kasu je već postavljen. Promenite ga u podešavanjima osoblja.'
        );
      }
      // First PIN right after activation: nothing was reset, so the owner's session stays valid.
      await this.employees.setPin(tenantId, employeeId, pin, tx, { keepSessions: true });
    });
  }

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

  async createStations(
    tenantId: string,
    input: CreateStationsInput
  ): Promise<CreateStationsResult> {
    // Shape is validated before a transaction opens: a refused input must cost nothing.
    const wanted = new Map<StationCode, string>();
    const list: unknown = (input as any)?.stations;
    if (!Array.isArray(list) || list.length === 0 || list.length > STATION_CATALOG.length) {
      throw new BadRequestException('Navedite od jedne do tri stanice.');
    }
    for (const item of list) {
      const code = item?.code as StationCode;
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!STATION_CATALOG.some((s) => s.code === code)) {
        throw new BadRequestException('Nepoznata stanica.');
      }
      if (!name || name.length > 50) {
        throw new BadRequestException('Naziv stanice mora imati od 1 do 50 znakova.');
      }
      // First occurrence of a code wins, so a duplicate cannot make two writers disagree.
      if (!wanted.has(code)) wanted.set(code, name);
    }

    return this.db.transaction(async (tx: any): Promise<CreateStationsResult> => {
      // Stations hang off the location the location step produced; without it there is nothing
      // to attach them to. This reads a claimed, tenant-scoped result_ref, never a client id.
      const locationId = await this.storedLocationId(tx, tenantId);
      if (!locationId) throw new ConflictException('Prvo napravite lokal.');

      const won = await this.onboarding.claimStep(tx, tenantId, 'stations', 'done', null);
      const requested = STATION_CATALOG.filter((s) => wanted.has(s.code));
      let created: string[] = [];
      if (won) {
        // DO NOTHING, not DO UPDATE: a station that already exists (made by hand before the
        // wizard) keeps its name. Only the first create sets names. RETURNING lists exactly the
        // rows this call inserted, so "created" never claims a pre-existing row.
        const inserted: Array<{ code: string }> = await tx
          .insert(kitchenStations)
          .values(
            requested.map((s) => ({
              tenantId,
              locationId,
              code: s.code,
              name: wanted.get(s.code) as string,
              displayOrder: s.displayOrder,
            }))
          )
          .onConflictDoNothing({ target: [kitchenStations.locationId, kitchenStations.code] })
          .returning({ code: kitchenStations.code });
        created = inserted.map((r) => r.code);
      }

      // Inactive rows count as existing on purpose: the unique index spans (location_id, code)
      // regardless of is_active, so a deactivated station cannot be re-created, and silently
      // reactivating or renaming it is not this step's call. They are reported as kept.
      const rows: Array<{ id: string; code: string }> = await tx
        .select({ id: kitchenStations.id, code: kitchenStations.code })
        .from(kitchenStations)
        .where(
          and(
            eq(kitchenStations.tenantId, tenantId),
            eq(kitchenStations.locationId, locationId),
            inArray(
              kitchenStations.code,
              requested.map((s) => s.code)
            )
          )
        );
      const stationIdsByCode: Record<string, string> = {};
      for (const r of rows) stationIdsByCode[r.code] = r.id;
      if (won) {
        // A requested code with no tenant-visible row means the insert hit a row that is not
        // ours (or vanished). Throwing rolls the claim back instead of marking the step done.
        const missing = requested.filter((s) => !(s.code in stationIdsByCode));
        if (missing.length > 0) {
          throw new ConflictException(
            // The names the owner gave in the wizard (Serbian), never the internal codes.
            'Stanice nisu napravljene: ' +
              missing.map((s) => wanted.get(s.code) ?? DEFAULT_STATION_NAMES[s.code]).join(', ') +
              '.'
          );
        }
      } else if (rows.length === 0) {
        throw new ConflictException('Korak "Stanice" je već obrađen, ali stanice nisu pronađene.');
      }
      const kept = requested
        .map((s) => s.code)
        .filter((c) => c in stationIdsByCode && !created.includes(c));
      return { stationIdsByCode, created, kept };
    });
  }

  /**
   * Makes area "Sala" with tables 1..count at the wizard's location. Safe to call again with a
   * higher count: only the missing numbers are inserted, so the step is also how a restaurant adds
   * tables later, and the answer says exactly how many this call made and how many already existed.
   *
   * Unlike the other steps the effect is NOT gated on winning the claim. The claim only settles the
   * step's status; what keeps concurrent or repeated calls from duplicating anything is the pair of
   * unique indexes (areas_code_location_idx, tables_number_area_idx) behind ON CONFLICT DO NOTHING.
   */
  async createTables(tenantId: string, count = 10): Promise<CreateTablesResult> {
    // Shape is validated before a transaction opens: a refused input must cost nothing.
    if (!Number.isInteger(count) || count < 1 || count > MAX_TABLES) {
      throw new BadRequestException(`Broj stolova mora biti od 1 do ${MAX_TABLES}.`);
    }

    return this.db.transaction(async (tx: any): Promise<CreateTablesResult> => {
      const locationId = await this.storedLocationId(tx, tenantId);
      if (!locationId) throw new ConflictException('Prvo napravite lokal.');
      // `tables` has no tenant column, so the tenant scope is this location. result_ref is a
      // claimed, tenant-scoped value, but it is re-checked against the tenant before anything is
      // written under it: a wrong or stale reference must not become a write into another tenant.
      const [own] = await tx
        .select({ id: locations.id })
        .from(locations)
        .where(and(eq(locations.id, locationId), eq(locations.tenantId, tenantId)))
        .limit(1);
      if (!own) throw new ConflictException('Lokal nije pronađen.');

      const inserted: Array<{ id: string }> = await tx
        .insert(areas)
        .values({
          locationId: own.id,
          name: SALA_NAME,
          code: SALA_CODE,
          displayOrder: 1,
        })
        .onConflictDoNothing({ target: [areas.locationId, areas.code] })
        .returning({ id: areas.id });
      let areaId = inserted[0]?.id;
      if (!areaId) {
        // The area exists already (made by hand, or by an earlier call). It is looked up on this
        // location only, never by code alone: another restaurant's "SALA" is not ours.
        const [existing] = await tx
          .select({ id: areas.id, isActive: areas.isActive })
          .from(areas)
          .where(and(eq(areas.locationId, own.id), eq(areas.code, SALA_CODE)))
          .limit(1);
        if (!existing) throw new ConflictException('Sala nije napravljena. Pokušajte ponovo.');
        // Tables put into a switched-off area would be invisible; reactivating it is not this
        // step's call, so it refuses and rolls back instead of reporting tables nobody can see.
        if (!existing.isActive) {
          throw new ConflictException('Sala je isključena. Uključite je pa pokušajte ponovo.');
        }
        areaId = existing.id as string;
      }

      await this.onboarding.claimStep(tx, tenantId, 'tables', 'done', areaId as string);

      const made: Array<{ number: number }> = await tx
        .insert(tables)
        .values(
          Array.from({ length: count }, (_, i) => ({ areaId: areaId as string, number: i + 1 }))
        )
        .onConflictDoNothing({ target: [tables.areaId, tables.number] })
        .returning({ number: tables.number });
      return { areaId: areaId as string, created: made.length, kept: count - made.length };
    });
  }

  /**
   * Step "Meni". `sample` copies the demo menu into THIS tenant as ordinary editable rows; `empty`
   * only settles the step.
   *
   * The claim comes first: a second press, or a concurrent one, loses it, writes nothing and
   * answers `copied:false` (a harmless double press is not an error). Only the winner looks at the
   * catalog, and a non-empty one refuses the sample with 409, which rolls the claim back so the
   * step stays pending and the owner can still pick "empty".
   *
   * `empty` still creates the tax profile and the payment methods: a restaurant cannot ring up a
   * sale without them, and they are not "menu" in the sense the owner is choosing about.
   */
  async loadMenu(tenantId: string, mode: 'empty' | 'sample'): Promise<LoadMenuResult> {
    if (mode !== 'empty' && mode !== 'sample') {
      throw new BadRequestException('Izaberite prazan meni ili primer menija.');
    }
    try {
      return await this.db.transaction(async (tx: any): Promise<LoadMenuResult> => {
        const locationId = await this.storedLocationId(tx, tenantId);
        if (!locationId) throw new ConflictException('Prvo napravite lokal.');
        // result_ref is claimed and tenant-scoped, but it is re-checked before anything is
        // written under it, as in createTables.
        const [own] = await tx
          .select({ id: locations.id })
          .from(locations)
          .where(and(eq(locations.id, locationId), eq(locations.tenantId, tenantId)))
          .limit(1);
        if (!own) throw new ConflictException('Lokal nije pronađen.');

        const won = await this.onboarding.claimStep(tx, tenantId, 'menu', 'done', mode);
        if (!won) {
          const existing = await this.countProducts(tx, tenantId);
          // The owner chose an empty menu earlier and has no products yet: the sample is still on
          // offer. The upgrade is itself a conditional UPDATE on result_ref = 'empty' whose
          // returned row is checked, so of any number of presses exactly one copies.
          if (
            mode === 'sample' &&
            existing === 0 &&
            (await this.upgradeEmptyToSample(tx, tenantId))
          ) {
            // fall through to the copy below
          } else {
            return { copied: false, products: existing, missingStationCodes: [] };
          }
        }

        const catalog: DemoCatalogInput = structuredClone({
          taxProfiles: DEMO_TAX_PROFILES,
          categories: mode === 'sample' ? DEMO_CATEGORIES : [],
          modifierGroups: mode === 'sample' ? DEMO_MODIFIER_GROUPS : [],
          products: mode === 'sample' ? DEMO_PRODUCTS : [],
          paymentMethods: DEMO_PAYMENT_METHODS,
        });
        if (mode === 'sample') {
          // UX guard only: what makes the copy happen at most once is the claim above.
          if ((await this.countProducts(tx, tenantId)) > 0) {
            throw new ConflictException('Meni već postoji, primer nije učitan.');
          }
          await this.ensureDefaultStations(tx, tenantId, own.id);
        }

        const ctx = createDemoWriteContext(tx as DemoTx, {
          tenantId,
          locationId: own.id,
          ts: new Date(),
        });
        const { products: n } = await writeDemoCatalog(ctx, catalog, { reuseExisting: true });
        return {
          copied: mode === 'sample',
          products: n,
          missingStationCodes:
            mode === 'sample' ? await this.missingStationCodes(tx, tenantId, own.id) : [],
        };
      });
    } catch (err) {
      // Outside the transaction on purpose, as in createLocation.
      const code = (err as any)?.code ?? (err as any)?.cause?.code;
      if (code === '23505') {
        throw new ConflictException('Meni je upravo napravljen drugim putem. Pokušajte ponovo.');
      }
      throw err;
    }
  }

  private async upgradeEmptyToSample(tx: any, tenantId: string): Promise<boolean> {
    const rows: unknown[] = await tx
      .update(onboardingSteps)
      .set({ resultRef: 'sample' })
      .where(
        and(
          eq(onboardingSteps.tenantId, tenantId),
          eq(onboardingSteps.stepKey, 'menu'),
          eq(onboardingSteps.resultRef, 'empty')
        )
      )
      .returning({ stepKey: onboardingSteps.stepKey });
    return rows.length === 1;
  }

  /** Station codes the sample's products use that this location has no station row for. */
  private async missingStationCodes(tx: any, tenantId: string, locationId: string) {
    const rows: Array<{ code: string }> = await tx
      .select({ code: kitchenStations.code })
      .from(kitchenStations)
      .where(
        and(eq(kitchenStations.tenantId, tenantId), eq(kitchenStations.locationId, locationId))
      );
    const have = new Set(rows.map((r) => r.code));
    return [...new Set(DEMO_PRODUCTS.map((p) => p.kitchenStation))].filter((c) => !have.has(c));
  }

  private async countProducts(tx: any, tenantId: string): Promise<number> {
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(products)
      .where(eq(products.tenantId, tenantId));
    return Number(row?.n ?? 0);
  }

  /**
   * Sample products name their station by code, so a location with no stations at all (the owner
   * skipped "Stanice") would leave every item without one. Only an empty location gets the three
   * defaults, with the names the stations step offers; a location that has any station is left
   * as its owner shaped it.
   */
  private async ensureDefaultStations(tx: any, tenantId: string, locationId: string) {
    const [existing] = await tx
      .select({ id: kitchenStations.id })
      .from(kitchenStations)
      .where(
        and(eq(kitchenStations.tenantId, tenantId), eq(kitchenStations.locationId, locationId))
      )
      .limit(1);
    if (existing) return;
    await tx
      .insert(kitchenStations)
      .values(
        STATION_CATALOG.map((s) => ({
          tenantId,
          locationId,
          code: s.code,
          name: DEFAULT_STATION_NAMES[s.code],
          displayOrder: s.displayOrder,
        }))
      )
      .onConflictDoNothing({ target: [kitchenStations.locationId, kitchenStations.code] });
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
