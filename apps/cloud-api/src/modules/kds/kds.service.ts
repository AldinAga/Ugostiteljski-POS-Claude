import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { eq, and, asc, inArray, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { KdsEventsService } from './kds-events.service';

const PG_UNIQUE_VIOLATION = '23505';

/**
 * Dozvoljene KDS tranzicije statusa stavke. Kuhinja samo „bump-uje" napred:
 * sent → preparing → ready (uz dozvoljen skok sent → ready za brzu pripremu).
 * Poništavanje/void i served su odgovornost POS modula, ne KDS-a.
 */
const KDS_ITEM_TRANSITIONS: Record<string, Set<string>> = {
  sent: new Set(['preparing', 'ready']),
  preparing: new Set(['ready']),
  ready: new Set([]),
};

/** Statusi narudžbi koje su vidljive na KDS board-u. */
const BOARD_ORDER_STATUSES = ['sent', 'in_progress'];

/** Statusi stavki koje se prikazuju na board-u (još nisu gotove). */
const BOARD_ITEM_STATUSES = ['sent', 'preparing'];

@Injectable()
export class KdsService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Optional/default so existing `new KdsService(db)` unit tests keep
    // working unchanged; Nest DI always supplies the real singleton.
    private readonly events: KdsEventsService = new KdsEventsService(),
  ) {}

  // ---------------------------------------------------------------------------
  // Stanice (kitchen stations)
  // ---------------------------------------------------------------------------

  /** Lista stanica za lokaciju, sortirano po displayOrder. */
  async listStations(locationId: string, tenantId?: string, includeInactive = false) {
    const predicates = [eq(schema.kitchenStations.locationId, locationId)];
    if (tenantId) predicates.push(eq(schema.kitchenStations.tenantId, tenantId));
    if (!includeInactive) predicates.push(eq(schema.kitchenStations.isActive, true));

    return this.db
      .select()
      .from(schema.kitchenStations)
      .where(and(...predicates))
      .orderBy(asc(schema.kitchenStations.displayOrder), asc(schema.kitchenStations.code));
  }

  /** Pronađi stanicu po ID-ju (opciono scoped na tenanta). */
  async findStation(id: string, tenantId?: string) {
    const predicates = [eq(schema.kitchenStations.id, id)];
    if (tenantId) predicates.push(eq(schema.kitchenStations.tenantId, tenantId));
    const [station] = await this.db
      .select()
      .from(schema.kitchenStations)
      .where(and(...predicates))
      .limit(1);
    if (!station) throw new NotFoundException('Kuhinjska stanica nije pronađena');
    return station;
  }

  async createStation(data: {
    tenantId: string;
    locationId: string;
    code: string;
    name: string;
    displayOrder?: number;
    settings?: Record<string, unknown>;
    isActive?: boolean;
  }) {
    // Referentni integritet: lokacija mora da pripada tenantu.
    await this.assertLocationBelongsToTenant(data.locationId, data.tenantId);

    const now = new Date();
    try {
      const [station] = await this.db
        .insert(schema.kitchenStations)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId,
          code: data.code,
          name: data.name,
          displayOrder: data.displayOrder ?? 0,
          settings: data.settings ?? {},
          isActive: data.isActive ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!station) throw new BadRequestException('Nije moguće kreirati kuhinjsku stanicu');
      return station;
    } catch (err) {
      // Duplikat koda stanice na istoj lokaciji → 409 Conflict.
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Kuhinjska stanica sa ovim kodom već postoji na lokaciji');
      }
      throw err;
    }
  }

  async updateStation(
    id: string,
    data: {
      name?: string;
      displayOrder?: number;
      settings?: Record<string, unknown>;
      isActive?: boolean;
    },
    tenantId?: string,
  ) {
    await this.findStation(id, tenantId);
    const set: Record<string, unknown> = {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.displayOrder !== undefined ? { displayOrder: data.displayOrder } : {}),
      ...(data.settings !== undefined ? { settings: data.settings } : {}),
      ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      updatedAt: new Date(),
    };

    const [updated] = await this.db
      .update(schema.kitchenStations)
      .set(set)
      .where(eq(schema.kitchenStations.id, id))
      .returning();
    return updated;
  }

  // ---------------------------------------------------------------------------
  // KDS board
  // ---------------------------------------------------------------------------

  /**
   * Board za jednu stanicu: aktivne narudžbe (sent / in_progress) sa stavkama
   * koje su dodeljene stanici i još nisu gotove (sent / preparing). Grupisane
   * po narudžbi, sa proteklim vremenom od slanja.
   */
  async getBoard(params: { locationId: string; stationId: string; tenantId?: string; businessDate?: string }) {
    const station = await this.findStation(params.stationId, params.tenantId);
    if (station.locationId !== params.locationId) {
      throw new BadRequestException('Stanica ne pripada ovoj lokaciji');
    }

    const orderPredicates = [
      eq(schema.orders.locationId, params.locationId),
      inArray(schema.orders.status as any, BOARD_ORDER_STATUSES),
    ];
    if (params.tenantId) orderPredicates.push(eq(schema.orders.tenantId, params.tenantId));
    if (params.businessDate) orderPredicates.push(eq(schema.orders.businessDate, params.businessDate));

    const orders = await this.db.query.orders.findMany({
      where: and(...orderPredicates),
      orderBy: [asc(schema.orders.openedAt)],
      with: {
        table: true,
        area: true,
        items: {
          where: and(
            eq(schema.orderItems.kitchenStation as any, station.code),
            inArray(schema.orderItems.status as any, BOARD_ITEM_STATUSES),
          ),
          orderBy: [asc(schema.orderItems.course), asc(schema.orderItems.displayOrder)],
          with: { modifiers: true },
        },
      },
    });

    const now = new Date().getTime();
    const rows = orders
      .filter((o: any) => o.items && o.items.length > 0)
      .map((o: any) => ({
        orderId: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        type: o.type,
        guestCount: o.guestCount,
        tableId: o.tableId,
        tableName: o.table ? (o.table.name ?? `Sto ${o.table.number}`) : null,
        areaName: o.area?.name ?? null,
        note: o.note,
        openedAt: o.openedAt,
        elapsedSeconds: this.elapsedSeconds(o.openedAt, now),
        items: o.items.map((item: any) => ({
          id: item.id,
          productName: item.productName,
          variantName: item.variantName,
          quantity: item.quantity,
          status: item.status,
          kitchenStation: item.kitchenStation,
          note: item.note,
          seatNumber: item.seatNumber,
          course: item.course,
          displayOrder: item.displayOrder,
          sentAt: item.sentAt,
          elapsedSeconds: this.elapsedSeconds(item.sentAt ?? item.createdAt, now),
          modifiers:
            item.modifiers?.map((m: any) => ({
              id: m.id,
              name: m.name,
              quantity: m.quantity,
              priceDeltaMinor: m.priceDeltaMinor,
            })) ?? [],
        })),
      }));

    return { station: { id: station.id, code: station.code, name: station.name }, orders: rows };
  }

  // ---------------------------------------------------------------------------
  // Stavke (bump + list)
  // ---------------------------------------------------------------------------

  /**
   * Bump-uj stavku na stanici: sent → preparing → ready.
   * Atomično u transakciji, sa optimističkim zaključavanjem na narudžbi.
   */
  async bumpItem(
    itemId: string,
    data: { orderId: string; toStatus: 'preparing' | 'ready'; employeeId?: string; expectedRevision?: number },
    tenantId?: string,
  ) {
    const toStatus = data.toStatus;
    // Populated inside the transaction only when a real transition happens,
    // so we know what/who to notify over WS *after* the commit succeeds.
    let changed: { tenantId: string; locationId: string; stationCode: string | null } | null = null;

    const result = await this.db.transaction(async (tx: any) => {
      const order = await this.ensureOrder(data.orderId, tx);
      if (tenantId && order.tenantId !== tenantId) {
        throw new NotFoundException('Narudžba nije pronađena');
      }
      if (['closed', 'voided', 'cancelled'].includes(order.status as string)) {
        throw new BadRequestException(`Narudžba je ${order.status} - nije moguće bump-ovati stavke`);
      }
      this.assertNotStale(order, data.expectedRevision);

      const [item] = await tx
        .select()
        .from(schema.orderItems)
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, data.orderId)))
        .limit(1);
      if (!item) throw new NotFoundException('Stavka nije pronađena u ovoj narudžbi');

      const current = item.status as string;
      if (current === toStatus) {
        // Idempotentno: već u ciljnom statusu → ništa ne menjamo, ništa ne emitujemo.
        return this.getOrderDetail(data.orderId, tx);
      }
      const allowed = KDS_ITEM_TRANSITIONS[current];
      if (!allowed || !allowed.has(toStatus)) {
        throw new BadRequestException(`Nedozvoljen KDS prelazak stavke ${current} → ${toStatus}`);
      }

      const now = new Date();
      const set: Record<string, unknown> = { status: toStatus, updatedAt: now };
      if (toStatus === 'ready') set.readyAt = now;

      await tx
        .update(schema.orderItems)
        .set(set)
        .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, data.orderId)));

      // Zabeleži KDS tranziciju u status history narudžbe.
      await this.recordStatus(tx, data.orderId, current as any, toStatus as any, data.employeeId, `KDS bump stavke ${itemId}`);

      await this.bumpRevision(data.orderId, tx, data.expectedRevision);

      changed = {
        tenantId: order.tenantId as string,
        locationId: order.locationId as string,
        stationCode: (item.kitchenStation as string | null) ?? null,
      };
      return this.getOrderDetail(data.orderId, tx);
    });

    if (changed) {
      // Fire-and-forget: WS push is a convenience on top of REST + polling,
      // never a correctness dependency, so we don't await/throw on it.
      this.notifyBoardChanged(changed).catch(() => {
        /* best-effort — REST response above already succeeded */
      });
    }
    return result;
  }

  /** Resolves the changed station's id and emits `KdsEventsService.boardChanged` for it. */
  private async notifyBoardChanged(changed: { tenantId: string; locationId: string; stationCode: string | null }): Promise<void> {
    if (!changed.stationCode) return;
    const [station] = await this.db
      .select()
      .from(schema.kitchenStations)
      .where(
        and(
          eq(schema.kitchenStations.code, changed.stationCode),
          eq(schema.kitchenStations.locationId, changed.locationId),
        ),
      )
      .limit(1);
    if (!station) return;
    this.events.emitBoardChanged({
      tenantId: changed.tenantId,
      locationId: changed.locationId,
      stationId: station.id,
    });
  }

  /** Lista stavki na stanici (za neposredni prikaz/izvoz), scoped na lokaciju. */
  async listItems(filters: {
    locationId: string;
    status?: string;
    kitchenStation?: string;
    orderId?: string;
    tenantId?: string;
    limit?: number;
    offset?: number;
  }) {
    const predicates = [eq(schema.orders.locationId, filters.locationId)];
    if (filters.tenantId) predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.status) predicates.push(eq(schema.orderItems.status as any, filters.status));
    if (filters.kitchenStation) predicates.push(eq(schema.orderItems.kitchenStation as any, filters.kitchenStation));
    if (filters.orderId) predicates.push(eq(schema.orderItems.orderId, filters.orderId));

    const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 200), 1), 1000);
    const offset = Math.max(Math.trunc(filters.offset ?? 0), 0);

    return this.db
      .select()
      .from(schema.orderItems)
      .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
      .where(and(...predicates))
      .orderBy(asc(schema.orderItems.sentAt), asc(schema.orderItems.createdAt))
      .limit(limit)
      .offset(offset);
  }

  // ---------------------------------------------------------------------------
  // Pomoćne metode
  // ---------------------------------------------------------------------------

  private async getOrderDetail(id: string, client: any) {
    const [order] = await client.select().from(schema.orders).where(eq(schema.orders.id, id)).limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');

    const items = await client
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, id))
      .orderBy(asc(schema.orderItems.displayOrder), asc(schema.orderItems.createdAt));
    return { ...order, items };
  }

  private async ensureOrder(id: string, client: any) {
    const [order] = await client.select().from(schema.orders).where(eq(schema.orders.id, id)).limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  private async assertLocationBelongsToTenant(locationId: string, tenantId: string) {
    const location = await this.db.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) => and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }

  private async bumpRevision(orderId: string, client: any, expectedRevision?: number): Promise<void> {
    const set = {
      revision: sql`${schema.orders.revision} + 1`,
      updatedAt: new Date(),
    };
    if (expectedRevision === undefined) {
      await client.update(schema.orders).set(set).where(eq(schema.orders.id, orderId));
      return;
    }
    const updated = await client
      .update(schema.orders)
      .set(set)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.revision, expectedRevision)))
      .returning({ id: schema.orders.id });
    if (!updated.length) {
      throw new ConflictException('Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo');
    }
  }

  private async recordStatus(
    client: any,
    orderId: string,
    fromStatus: string | null,
    toStatus: string,
    employeeId?: string,
    note?: string,
  ): Promise<void> {
    await client.insert(schema.orderStatusHistory).values({
      id: crypto.randomUUID(),
      orderId,
      fromStatus: fromStatus as any,
      toStatus: toStatus as any,
      employeeId,
      note,
      createdAt: new Date(),
    });
  }

  private assertNotStale(order: any, expectedRevision?: number): void {
    if (expectedRevision !== undefined && Number(order.revision) !== Number(expectedRevision)) {
      throw new ConflictException('Narudžba je istovremeno izmenjena — osvežite podatke i pokušajte ponovo');
    }
  }

  private elapsedSeconds(date: Date | string | null | undefined, now: number): number {
    if (!date) return 0;
    const t = new Date(date).getTime();
    if (Number.isNaN(t)) return 0;
    return Math.max(0, Math.floor((now - t) / 1000));
  }

  private isUniqueViolation(err: any): boolean {
    return !!err && typeof err === 'object' && err.code === PG_UNIQUE_VIOLATION;
  }
}
