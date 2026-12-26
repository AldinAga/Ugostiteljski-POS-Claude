import { KdsService } from './kds.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';

type Row = Record<string, any>;

function q(rows: Row[]) {
  const promise = Promise.resolve(rows);
  const result: any = {
    limit: jest.fn(() => q(rows)),
    offset: jest.fn(() => q(rows)),
    orderBy: jest.fn(() => q(rows)),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  };
  return result;
}

function makeStationRow(overrides: Partial<any> = {}) {
  return {
    id: 'station-1',
    tenantId: 't1',
    locationId: 'loc-1',
    code: 'Kitchen',
    name: 'Kuhinja',
    displayOrder: 1,
    settings: {},
    isActive: true,
    ...overrides,
  };
}

function makeOrderRow(overrides: Partial<any> = {}) {
  return {
    id: 'order-1',
    tenantId: 't1',
    locationId: 'loc-1',
    tableId: 'table-1',
    orderNumber: 3,
    status: 'sent',
    type: 'dine_in',
    guestCount: 4,
    revision: 1,
    openedAt: new Date(),
    ...overrides,
  };
}

function makeItemRow(overrides: Partial<any> = {}) {
  return {
    id: 'item-1',
    orderId: 'order-1',
    productName: 'Pica Margarita',
    variantName: null,
    quantity: 1,
    status: 'sent',
    kitchenStation: 'Kitchen',
    note: null,
    course: 1,
    displayOrder: 1,
    sentAt: new Date(),
    createdAt: new Date(),
    ...overrides,
  };
}

function makeDb(overrides: Partial<any> = {}) {
  const db: any = {
    select: jest.fn(() => ({
      from: jest.fn((table: any) => {
        const rows = overrides.selectRows?.(table) ?? [];
        const p = Promise.resolve(rows);
        const chain: any = {
          then: p.then.bind(p),
          catch: p.catch.bind(p),
          finally: p.finally.bind(p),
          innerJoin: jest.fn(() => chain),
          where: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          limit: jest.fn(() => chain),
          offset: jest.fn(() => chain),
        };
        return chain;
      }),
    })),
    insert: jest.fn(() => ({
      values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
    })),
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
      })),
    })),
    transaction: jest.fn(),
    query: {
      locations: { findFirst: jest.fn().mockResolvedValue({ id: 'loc-1', tenantId: 't1' }) },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
    },
    ...overrides,
  };
  return db;
}

describe('KdsService', () => {
  let db: any;
  let service: KdsService;

  describe('listStations', () => {
    it('primenjuje filter lokacije i aktivnosti', async () => {
      const rows = [makeStationRow()];
      db = makeDb({ selectRows: (table: any) => (table === schema.kitchenStations ? rows : []) });
      service = new KdsService(db);

      const result = await service.listStations('loc-1', 't1');
      expect(result).toEqual(rows);
    });
  });

  describe('createStation', () => {
    it('kreira stanicu uz validaciju lokacije', async () => {
      const row = makeStationRow();
      db = makeDb();
      db.insert.mockReturnValue({
        values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([row]) })),
      });
      service = new KdsService(db);

      const created = await service.createStation({
        tenantId: 't1',
        locationId: 'loc-1',
        code: 'Kitchen',
        name: 'Kuhinja',
      });
      expect(created).toEqual(row);
      expect(db.query.locations.findFirst).toHaveBeenCalled();
    });

    it('odbija lokaciju koja ne pripada tenantu', async () => {
      db = makeDb();
      db.query.locations.findFirst.mockResolvedValue(undefined);
      service = new KdsService(db);
      await expect(
        service.createStation({ tenantId: 't1', locationId: 'loc-outside', code: 'X', name: 'X' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('mapira dupli kod na ConflictException (unique violation)', async () => {
      db = makeDb();
      db.insert.mockReturnValue({
        values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue({ code: '23505' }) })),
      });
      service = new KdsService(db);
      await expect(
        service.createStation({
          tenantId: 't1',
          locationId: 'loc-1',
          code: 'Kitchen',
          name: 'Kuhinja',
        })
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('findStation', () => {
    it('baca NotFoundException kada stanica ne postoji', async () => {
      db = makeDb({ selectRows: () => [] });
      service = new KdsService(db);
      await expect(service.findStation('nema', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('vraca stanicu kada postoji', async () => {
      const row = makeStationRow();
      db = makeDb({ selectRows: (table: any) => (table === schema.kitchenStations ? [row] : []) });
      service = new KdsService(db);
      await expect(service.findStation('station-1', 't1')).resolves.toEqual(row);
    });
  });

  describe('updateStation', () => {
    it('azurira samo prosleđena polja', async () => {
      const row = makeStationRow({ name: 'Nova kuhinja' });
      db = makeDb({ selectRows: (table: any) => (table === schema.kitchenStations ? [row] : []) });
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([row]) })),
        })),
      });
      service = new KdsService(db);

      const result = await service.updateStation('station-1', { name: 'Nova kuhinja' }, 't1');
      expect(result.name).toBe('Nova kuhinja');
    });

    it('baca NotFoundException za nepoznatu stanicu', async () => {
      db = makeDb({ selectRows: () => [] });
      service = new KdsService(db);
      await expect(service.updateStation('nema', { name: 'X' }, 't1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });
  });

  describe('getBoard', () => {
    it('odbija stanicu koja ne pripada lokaciji', async () => {
      const row = makeStationRow({ locationId: 'other-loc' });
      db = makeDb({ selectRows: (table: any) => (table === schema.kitchenStations ? [row] : []) });
      service = new KdsService(db);
      await expect(
        service.getBoard({ tenantId: 't1', locationId: 'loc-1', stationId: 'station-1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('vraca samo narudžbe sa aktivnim stavkama na stanici (čita ProductionTicket/Item, ne order_items)', async () => {
      const station = makeStationRow();
      const order = makeOrderRow({ areaId: 'area-1' });
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        sourceOrderNumber: 3,
        status: 'queued',
        sentAt: new Date(),
      };
      const ticketItem = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pica Margarita',
        variantNameSnapshot: null,
        quantitySnapshot: 1,
        modifierSnapshot: [{ name: 'Extra kačkavalj', priceDeltaMinor: 15000, quantity: 1 }],
        noteSnapshot: null,
        seatNumberSnapshot: null,
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'queued',
        queuedAt: new Date(),
      };
      const table = { id: 'table-1', name: 'Sto 3', number: 3 };
      const area = { id: 'area-1', name: 'Sala' };

      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [station];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [order];
          if (t === schema.productionTicketItems) return [ticketItem];
          if (t === schema.tables) return [table];
          if (t === schema.areas) return [area];
          return [];
        },
      });
      service = new KdsService(db);

      const board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.station.code).toBe('Kitchen');
      expect(board.orders).toHaveLength(1);
      expect(board.orders[0].orderId).toBe('order-1');
      expect(board.orders[0].tableName).toBe('Sto 3');
      expect(board.orders[0].areaName).toBe('Sala');
      expect(board.orders[0].items[0].status).toBe('sent'); // internal 'queued' → board 'sent'
      expect(board.orders[0].items[0].modifiers[0].name).toBe('Extra kačkavalj');
      expect(typeof board.orders[0].elapsedSeconds).toBe('number');
    });

    it('izostavlja ticket bez aktivnih (queued/preparing) stavki — sve već ready', async () => {
      const station = makeStationRow();
      const order = makeOrderRow();
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        sourceOrderNumber: 3,
        status: 'ready',
        sentAt: new Date(),
      };
      const readyItem = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pasta',
        quantitySnapshot: 1,
        modifierSnapshot: [],
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'ready',
        queuedAt: new Date(),
      };
      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [station];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [order];
          if (t === schema.productionTicketItems) return [readyItem];
          return [];
        },
      });
      service = new KdsService(db);

      const board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders).toHaveLength(0);
    });
  });

  // Split bill / plaćanje po stavkama vs. kuhinjski ekran (docs/analysis/kds-split-bill-impact.md).
  // Plaćeno ne sme da sakrije jelo koje je još u pripremi.
  describe('getBoard — plaćena stavka u pripremi', () => {
    async function boardFor(orderOverrides: Partial<any>) {
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        status: 'preparing',
        sentAt: new Date(),
      };
      const ticketItem = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pica Margarita',
        quantitySnapshot: 1,
        modifierSnapshot: [],
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'preparing',
        queuedAt: new Date(),
      };
      const db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [makeStationRow()];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [makeOrderRow(orderOverrides)];
          if (t === schema.productionTicketItems) return [ticketItem];
          return [];
        },
      });
      return new KdsService(db).getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
    }

    it('delimično plaćen račun (split) ostaje na board-u sa stavkom u pripremi', async () => {
      const board = await boardFor({
        status: 'in_progress',
        totalMinor: 200000,
        paidMinor: 100000,
      });
      expect(board.orders).toHaveLength(1);
      expect(board.orders[0].items.map((i: any) => i.id)).toEqual(['item-1']);
      expect(board.orders[0].items[0].status).toBe('preparing');
    });

    // ZNAN RIZIK, nije popravljen (backend vodi drugi chat): potpuno plaćen račun postaje
    // 'closed', a getBoard prima samo 'sent'/'in_progress', pa jelo u pripremi nestaje sa ekrana
    // (i bumpItem odbija 'closed'). `it.failing` prolazi dok je rizik prisutan; kad se backend
    // popravi test pocrveni, i tada ga treba pretvoriti u običan `it`.
    it.failing(
      'potpuno plaćen (closed) račun sa stavkom u pripremi ostaje na board-u',
      async () => {
        const board = await boardFor({
          status: 'closed',
          totalMinor: 200000,
          paidMinor: 200000,
        });
        expect(board.orders).toHaveLength(1);
      }
    );
  });

  describe('bumpItem', () => {
    // `itemStatus` je interni ProductionTicketItem status ('queued'|'preparing'|'ready').
    // 'queued' je ekvivalent starog order_items.status === 'sent'.
    function makeTx(itemStatus = 'queued', order: Row = makeOrderRow()) {
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: itemStatus,
        version: 1,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: itemStatus,
        version: 1,
        firstStartedAt: null,
      };
      const tx: any = {
        orderRow: order,
        ticketItemRow,
        ticketRow,
        select: jest.fn(() => ({
          from: jest.fn((table: any) => {
            const rows =
              table === schema.orders
                ? [order]
                : table === schema.productionTicketItems
                  ? [ticketItemRow]
                  : table === schema.productionTickets
                    ? [ticketRow]
                    : [];
            return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
          }),
        })),
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]) })),
          })),
        })),
        insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      };
      return tx;
    }

    it('bump queued → ready unutar transakcije, menja ProductionTicketItem i mirror-uje na order_items, beleži istoriju', async () => {
      const tx = makeTx('queued');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);

      const result = await service.bumpItem(
        'item-1',
        { orderId: 'order-1', toStatus: 'ready' },
        't1'
      );
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(tx.update).toHaveBeenCalledWith(schema.productionTicketItems);
      expect(tx.update).toHaveBeenCalledWith(schema.orderItems);
      expect(tx.update).toHaveBeenCalledWith(schema.productionTickets);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(result).toMatchObject({ id: 'order-1' });
    });

    it('lost race (item voided/bumped meanwhile): the claim matches no row -> 409, nothing else is written', async () => {
      const tx = makeTx('queued');
      // The conditional UPDATE (… WHERE id = ? AND status = <the status validated>) matches nothing.
      tx.update = jest.fn(() => ({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
        })),
      }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1')
      ).rejects.toBeInstanceOf(ConflictException);
      // Only the claim was attempted: the mirror, the ticket status and the history stay untouched.
      expect(tx.update).toHaveBeenCalledTimes(1);
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('odbija nedozvoljen prelazak (ready → preparing)', async () => {
      const tx = makeTx('ready');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'preparing' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    describe("scoped to a terminal's location", () => {
      async function run(action: 'bump' | 'recall', orderLocation: string, scopeLocation?: string) {
        const tx = makeTx(
          action === 'recall' ? 'ready' : 'queued',
          makeOrderRow({ locationId: orderLocation })
        );
        db = makeDb();
        db.transaction.mockImplementation(async (cb: any) => cb(tx));
        service = new KdsService(db);
        const scope = scopeLocation ? { locationId: scopeLocation } : undefined;
        const promise =
          action === 'bump'
            ? service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1', scope)
            : service.recallItem('item-1', { orderId: 'order-1' }, 't1', scope);
        return { tx, promise };
      }

      it.each(['bump', 'recall'] as const)(
        '%s of an order in another location of the same tenant is not found and writes nothing',
        async (action) => {
          const { tx, promise } = await run(action, 'loc-1', 'loc-2');
          await expect(promise).rejects.toBeInstanceOf(NotFoundException);
          expect(tx.update).not.toHaveBeenCalled();
          expect(tx.insert).not.toHaveBeenCalled();
        }
      );

      it.each(['bump', 'recall'] as const)(
        '%s in the terminal own location goes through (control for the refusal above)',
        async (action) => {
          const { tx, promise } = await run(action, 'loc-1', 'loc-1');
          await expect(promise).resolves.toBeDefined();
          expect(tx.update).toHaveBeenCalled();
        }
      );

      it('an employee session passes no scope and reaches every location of its tenant', async () => {
        const { promise } = await run('bump', 'loc-7');
        await expect(promise).resolves.toBeDefined();
      });
    });

    it('odbija bump na zatvorenoj narudžbi', async () => {
      const tx = makeTx('queued', makeOrderRow({ status: 'closed' }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('baca ConflictException kada je narudžba zastarela (expectedRevision)', async () => {
      const tx = makeTx('queued', makeOrderRow({ revision: 5 }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem(
          'item-1',
          { orderId: 'order-1', toStatus: 'ready', expectedRevision: 4 },
          't1'
        )
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('ne vraća narudžbu drugog tenanta (tenant scoping)', async () => {
      const tx = makeTx('queued', makeOrderRow({ tenantId: 't2' }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('baca NotFoundException kada stavka ne postoji (nema ProductionTicketItem za nju)', async () => {
      const tx = makeTx('queued');
      tx.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          const rows = table === schema.orders ? [tx.orderRow] : [];
          return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
        }),
      }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.bumpItem('item-missing', { orderId: 'order-1', toStatus: 'ready' }, 't1')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('idempotentno: stavka već u ciljnom statusu → ništa se ne menja', async () => {
      const tx = makeTx('ready');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);

      const result = await service.bumpItem(
        'item-1',
        { orderId: 'order-1', toStatus: 'ready' },
        't1'
      );
      expect(result).toMatchObject({ id: 'order-1' });
      expect(tx.update).not.toHaveBeenCalled();
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('baca ConflictException kada optimistička revizija ne matira u bumpRevision', async () => {
      const tx = makeTx('queued');
      // bumpRevision: update(...).set(...).where(...).returning() → prazno
      tx.update = jest.fn(() => ({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
        })),
      }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);

      await expect(
        service.bumpItem(
          'item-1',
          { orderId: 'order-1', toStatus: 'ready', expectedRevision: 1 },
          't1'
        )
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('getBoard — SLA state', () => {
    function makeSlaBoard(station: Row, elapsedMinutesAgo: number) {
      const order = makeOrderRow();
      const sentAt = new Date(Date.now() - elapsedMinutesAgo * 60 * 1000);
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        sourceOrderNumber: 3,
        status: 'queued',
        sentAt,
      };
      const item = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pica',
        quantitySnapshot: 1,
        modifierSnapshot: [],
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'queued',
        queuedAt: sentAt,
      };
      return makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [station];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [order];
          if (t === schema.productionTicketItems) return [item];
          return [];
        },
      });
    }

    it('koristi globalni default prag (10min warning / 15min critical) kada stanica nema settings override', async () => {
      const station = makeStationRow({ settings: {} });
      db = makeSlaBoard(station, 5); // 5 min < 10 min warning
      service = new KdsService(db);
      let board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders[0].items[0].slaState).toBe('ok');
      expect(board.station.slaWarningSeconds).toBe(600);
      expect(board.station.slaCriticalSeconds).toBe(900);

      db = makeSlaBoard(station, 11); // 11 min >= 10 min warning, < 15 min critical
      service = new KdsService(db);
      board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders[0].items[0].slaState).toBe('warning');
      expect(board.orders[0].slaState).toBe('warning');

      db = makeSlaBoard(station, 16); // 16 min >= 15 min critical
      service = new KdsService(db);
      board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders[0].items[0].slaState).toBe('critical');
      expect(board.orders[0].slaState).toBe('critical');
    });

    it('poštuje per-station override iz kitchenStations.settings', async () => {
      const station = makeStationRow({
        settings: { slaWarningSeconds: 60, slaCriticalSeconds: 120 },
      });
      db = makeSlaBoard(station, 3); // 180s >= 120s critical override
      service = new KdsService(db);
      const board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.station).toMatchObject({ slaWarningSeconds: 60, slaCriticalSeconds: 120 });
      expect(board.orders[0].items[0].slaState).toBe('critical');
    });

    it('readOnly (expired licence): a critical board does not claim the SLA alert; normally it does', async () => {
      const station = makeStationRow({ settings: {} });
      const board = async (readOnly: boolean) => {
        service = new KdsService(makeSlaBoard(station, 16)); // past the 15 min critical
        const claim = jest
          .spyOn(service as any, 'claimAndRaiseCriticalCrossings')
          .mockResolvedValue(undefined);
        const out = await service.getBoard({
          locationId: 'loc-1',
          stationId: 'station-1',
          tenantId: 't1',
          readOnly,
        });
        return { claim, out };
      };
      const normal = await board(false);
      expect(normal.out.orders[0].items[0].slaState).toBe('critical');
      expect(normal.claim).toHaveBeenCalledTimes(1);

      const lapsed = await board(true);
      // The board still shows the critical state, but nothing is written and nothing is sent.
      expect(lapsed.out.orders[0].items[0].slaState).toBe('critical');
      expect(lapsed.claim).not.toHaveBeenCalled();
    });

    it('boundary: elapsed tačno na pragu se već tretira kao dostignut (>=)', async () => {
      const station = makeStationRow({
        settings: { slaWarningSeconds: 100, slaCriticalSeconds: 200 },
      });
      const order = makeOrderRow();
      const sentAt = new Date(Date.now() - 100 * 1000); // exactly at warning threshold
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        sourceOrderNumber: 3,
        status: 'queued',
        sentAt,
      };
      const item = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pica',
        quantitySnapshot: 1,
        modifierSnapshot: [],
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'queued',
        queuedAt: sentAt,
      };
      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [station];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [order];
          if (t === schema.productionTicketItems) return [item];
          return [];
        },
      });
      service = new KdsService(db);
      const board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders[0].items[0].slaState).toBe('warning');
    });
  });

  describe('kds.ticket_critical notification producer (Phase 6 §24)', () => {
    function makeSlaBoardDb(
      station: Row,
      elapsedMinutesAgo: number,
      itemOverrides: Partial<any> = {}
    ) {
      const order = makeOrderRow();
      const sentAt = new Date(Date.now() - elapsedMinutesAgo * 60 * 1000);
      const ticket = {
        id: 'ticket-1',
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
        sourceOrderId: 'order-1',
        sourceOrderNumber: 3,
        status: 'queued',
        sentAt,
      };
      const item = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        nameSnapshot: 'Pica',
        quantitySnapshot: 1,
        modifierSnapshot: [],
        courseSnapshot: 1,
        displayOrderSnapshot: 1,
        status: 'queued',
        queuedAt: sentAt,
        // NULL = no SLA alert outstanding for this item (see migration 0017).
        slaAlertLevel: null as string | null,
        slaAlertedAt: null as Date | null,
        ...itemOverrides,
      };
      // The crossing is claimed with a conditional UPDATE
      // (`... WHERE id IN (...) AND sla_alert_level IS NULL RETURNING *`), so the
      // store must model that: the row comes back only while the marker is still
      // NULL, and setting it is what makes a second poll a no-op.
      const claim = jest.fn(() => {
        if (item.slaAlertLevel) return [];
        item.slaAlertLevel = 'critical';
        item.slaAlertedAt = new Date();
        return [{ ...item }];
      });
      return makeDb({
        selectRows: (t: any) => {
          if (t === schema.kitchenStations) return [station];
          if (t === schema.productionTickets) return [ticket];
          if (t === schema.orders) return [order];
          if (t === schema.productionTicketItems) return [item];
          return [];
        },
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({ returning: jest.fn(async () => claim()) })),
          })),
        })),
      });
    }

    it('getBoard raises kds.ticket_critical (with the exact dedupKey/payload) when an item is in the critical SLA state', async () => {
      const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
      const station = makeStationRow({ settings: {} });
      db = makeSlaBoardDb(station, 16); // >= 15min default critical threshold
      service = new KdsService(db, undefined, notifications as any);

      const board = await service.getBoard({
        locationId: 'loc-1',
        stationId: 'station-1',
        tenantId: 't1',
      });
      expect(board.orders[0].items[0].slaState).toBe('critical');

      expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(notifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 't1',
          eventType: 'kds.ticket_critical',
          dedupKey: 'kds.ticket_critical:item-1',
          locationId: 'loc-1',
          payload: expect.objectContaining({
            orderId: 'order-1',
            itemId: 'item-1',
            stationCode: 'Kitchen',
          }),
        })
      );
    });

    it('getBoard does NOT call raiseEvent for an item that is only "ok" or "warning" (no threshold crossed)', async () => {
      const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
      const station = makeStationRow({ settings: {} });
      db = makeSlaBoardDb(station, 5); // well under warning
      service = new KdsService(db, undefined, notifications as any);

      await service.getBoard({ locationId: 'loc-1', stationId: 'station-1', tenantId: 't1' });
      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });

    it('getBoard raises ONCE per crossing no matter how often the board is polled (the persisted marker, not the engine cooldown, is what stops the repeat)', async () => {
      // This used to assert the opposite — that every poll called raiseEvent and the
      // notification engine's cooldown absorbed the repeats. That was the bug: getBoard
      // is polled every couple of seconds by each KDS screen and again by every WS board
      // broadcast, so the "absorbed" repeats still cost a rule lookup and a
      // notification_events UPDATE per poll, per critical item, per screen — and made
      // occurrence_count count polls rather than occurrences, which is the number shown
      // to users as the "Nx ponovljeno" badge.
      const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
      const station = makeStationRow({ settings: {} });
      db = makeSlaBoardDb(station, 20);
      service = new KdsService(db, undefined, notifications as any);

      await service.getBoard({ locationId: 'loc-1', stationId: 'station-1', tenantId: 't1' });
      await service.getBoard({ locationId: 'loc-1', stationId: 'station-1', tenantId: 't1' });
      await service.getBoard({ locationId: 'loc-1', stationId: 'station-1', tenantId: 't1' });

      expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(notifications.raiseEvent.mock.calls[0][0].dedupKey).toBe('kds.ticket_critical:item-1');
    });

    // OBRISAN: 'getBoard does not call raiseEvent when tenantId is omitted'.
    //
    // Premisa mu je bila da se `getBoard` MOŽE pozvati bez tenanta. Sada ne
    // može — parametar je obavezan, pa je izostavljanje greška pri prevođenju.
    // Test koji opisuje stanje koje se više ne može napraviti ne opisuje ništa,
    // a prilagoditi ga značilo bi izmisliti mu novu svrhu.

    it('bumpItem to "ready" raises a recovered:true kds.ticket_critical event (same dedupKey) when the item was critical the instant before the bump', async () => {
      const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
      const order = makeOrderRow();
      const staleQueuedAt = new Date(Date.now() - 20 * 60 * 1000); // 20min ago, well past critical
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: 'preparing',
        version: 1,
        queuedAt: staleQueuedAt,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: 'preparing',
        version: 1,
        firstStartedAt: new Date(),
        sentAt: staleQueuedAt,
      };
      const station = makeStationRow({ settings: {} });
      const tx: any = {
        select: jest.fn(() => ({
          from: jest.fn((table: any) => {
            const rows =
              table === schema.orders
                ? [order]
                : table === schema.productionTicketItems
                  ? [ticketItemRow]
                  : table === schema.productionTickets
                    ? [ticketRow]
                    : table === schema.kitchenStations
                      ? [station]
                      : [];
            return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
          }),
        })),
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]) })),
          })),
        })),
        insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      };
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db, undefined, notifications as any);

      await service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1');

      // Wait a tick — the recovered raise is fire-and-forget after the transaction commits.
      await new Promise((resolve) => setImmediate(resolve));

      expect(notifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 't1',
          eventType: 'kds.ticket_critical',
          dedupKey: 'kds.ticket_critical:item-1',
          recovered: true,
        })
      );
    });

    it('bumpItem to "ready" does NOT raise a recovery event when the item was never critical', async () => {
      const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
      const order = makeOrderRow();
      const freshQueuedAt = new Date(); // just queued, nowhere near critical
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: 'preparing',
        version: 1,
        queuedAt: freshQueuedAt,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: 'preparing',
        version: 1,
        firstStartedAt: new Date(),
        sentAt: freshQueuedAt,
      };
      const station = makeStationRow({ settings: {} });
      const tx: any = {
        select: jest.fn(() => ({
          from: jest.fn((table: any) => {
            const rows =
              table === schema.orders
                ? [order]
                : table === schema.productionTicketItems
                  ? [ticketItemRow]
                  : table === schema.productionTickets
                    ? [ticketRow]
                    : table === schema.kitchenStations
                      ? [station]
                      : [];
            return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
          }),
        })),
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]) })),
          })),
        })),
        insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      };
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db, undefined, notifications as any);

      await service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1');
      await new Promise((resolve) => setImmediate(resolve));

      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });
  });

  describe('getExpo', () => {
    function makeExpoRow(overrides: Partial<any> = {}) {
      return {
        id: 'order-1',
        tenantId: 't1',
        locationId: 'loc-1',
        tableId: 'table-1',
        areaId: 'area-1',
        orderNumber: 5,
        status: 'sent',
        type: 'dine_in',
        ...overrides,
      };
    }

    it('allReady je false dok bilo koja stanica nije ready — multi-station porudžbina', async () => {
      const order = makeExpoRow();
      const stationHot = makeStationRow({ id: 'st-hot', code: 'Hot', name: 'Hot Kitchen' });
      const stationCold = makeStationRow({ id: 'st-cold', code: 'Cold', name: 'Cold Kitchen' });
      const ticketHot = {
        id: 'tk-hot',
        sourceOrderId: 'order-1',
        stationId: 'st-hot',
        status: 'ready',
        sentAt: new Date(),
        readyAt: new Date(),
      };
      const ticketCold = {
        id: 'tk-cold',
        sourceOrderId: 'order-1',
        stationId: 'st-cold',
        status: 'preparing',
        sentAt: new Date(),
        readyAt: null,
      };

      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.orders) return [order];
          if (t === schema.productionTickets) return [ticketHot, ticketCold];
          if (t === schema.kitchenStations) return [stationHot, stationCold];
          if (t === schema.tables) return [{ id: 'table-1', name: 'Sto 3', number: 3 }];
          if (t === schema.areas) return [{ id: 'area-1', name: 'Sala' }];
          return [];
        },
      });
      service = new KdsService(db);

      const expo = await service.getExpo({ locationId: 'loc-1', tenantId: 't1' });
      expect(expo.orders).toHaveLength(1);
      expect(expo.orders[0].allReady).toBe(false);
      expect(expo.orders[0].overallState).toBe('IN_PROGRESS');
      const hot = expo.orders[0].stations.find((s: any) => s.stationId === 'st-hot');
      const cold = expo.orders[0].stations.find((s: any) => s.stationId === 'st-cold');
      expect(hot.status).toBe('ready');
      expect(cold.status).toBe('preparing');
    });

    it('allReady je true tek kada SVE stanice postanu ready', async () => {
      const order = makeExpoRow();
      const stationHot = makeStationRow({ id: 'st-hot', code: 'Hot', name: 'Hot Kitchen' });
      const stationCold = makeStationRow({ id: 'st-cold', code: 'Cold', name: 'Cold Kitchen' });
      const ticketHot = {
        id: 'tk-hot',
        sourceOrderId: 'order-1',
        stationId: 'st-hot',
        status: 'ready',
        sentAt: new Date(),
        readyAt: new Date(),
      };
      const ticketCold = {
        id: 'tk-cold',
        sourceOrderId: 'order-1',
        stationId: 'st-cold',
        status: 'ready',
        sentAt: new Date(),
        readyAt: new Date(),
      };

      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.orders) return [order];
          if (t === schema.productionTickets) return [ticketHot, ticketCold];
          if (t === schema.kitchenStations) return [stationHot, stationCold];
          if (t === schema.tables) return [{ id: 'table-1', name: 'Sto 3', number: 3 }];
          if (t === schema.areas) return [{ id: 'area-1', name: 'Sala' }];
          return [];
        },
      });
      service = new KdsService(db);

      const expo = await service.getExpo({ locationId: 'loc-1', tenantId: 't1' });
      expect(expo.orders[0].allReady).toBe(true);
      expect(expo.orders[0].overallState).toBe('READY');
      expect(expo.orders[0].allReadyAt).not.toBeNull();
    });

    it('narudžba bez production tickets se ne pojavljuje u Expo listi', async () => {
      const order = makeExpoRow();
      db = makeDb({
        selectRows: (t: any) => {
          if (t === schema.orders) return [order];
          if (t === schema.productionTickets) return [];
          return [];
        },
      });
      service = new KdsService(db);
      const expo = await service.getExpo({ locationId: 'loc-1', tenantId: 't1' });
      expect(expo.orders).toHaveLength(0);
    });
  });

  describe('bumpItem — Expo order-ready notification', () => {
    function makeOrderReadyTx(options: { otherStationStatus: string; currentItemStatus?: string }) {
      const order = makeOrderRow({ tableId: 'table-1' });
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: options.currentItemStatus ?? 'preparing',
        version: 1,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: 'preparing',
        version: 1,
        firstStartedAt: new Date(),
        tableDisplayNameSnapshot: 'Sto 3',
      };
      const otherTicketRow: Row = {
        id: 'ticket-2',
        sourceOrderId: 'order-1',
        stationId: 'station-2',
        status: options.otherStationStatus,
        version: 1,
      };
      const tx: any = {
        select: jest.fn(() => ({
          from: jest.fn((table: any) => {
            const rows =
              table === schema.orders
                ? [order]
                : table === schema.productionTicketItems
                  ? [ticketItemRow]
                  : table === schema.productionTickets
                    ? [ticketRow, otherTicketRow]
                    : [];
            return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
          }),
        })),
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]) })),
          })),
        })),
        insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      };
      return tx;
    }

    it('emituje order-ready tačno jednom kada je poslednja stanica bump-ovana na ready', async () => {
      const tx = makeOrderReadyTx({ otherStationStatus: 'ready' });
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      const emitSpy = jest.spyOn((service as any).events, 'emitOrderReady');

      await service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1');
      // Fire-and-forget: notifyOrderReady runs after the returned promise resolves synchronously in-line here.
      await Promise.resolve();

      expect(emitSpy).toHaveBeenCalledTimes(1);
      expect(emitSpy).toHaveBeenCalledWith(
        expect.objectContaining({ orderId: 'order-1', tableDisplayName: 'Sto 3' })
      );
    });

    it('suppressOrderReady: stanje se primenjuje, ali se order-ready NE emituje (zastareo offline događaj)', async () => {
      const tx = makeOrderReadyTx({ otherStationStatus: 'ready' });
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      const emitSpy = jest.spyOn((service as any).events, 'emitOrderReady');

      await service.bumpItem(
        'item-1',
        { orderId: 'order-1', toStatus: 'ready' },
        't1',
        {},
        { suppressOrderReady: true }
      );
      await Promise.resolve();

      expect(emitSpy).not.toHaveBeenCalled();
      // The same bump without the flag does emit (the first test above), so this is not vacuous.
      expect(tx.update).toHaveBeenCalled();
    });

    it('ne emituje order-ready dok druga stanica nije ready', async () => {
      const tx = makeOrderReadyTx({ otherStationStatus: 'preparing' });
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      const emitSpy = jest.spyOn((service as any).events, 'emitOrderReady');

      await service.bumpItem('item-1', { orderId: 'order-1', toStatus: 'ready' }, 't1');
      await Promise.resolve();

      expect(emitSpy).not.toHaveBeenCalled();
    });
  });

  describe('recallItem', () => {
    // `lastSet` hvata polja prosleđena poslednjem `.set(...)` po tabeli, tako
    // da testovi mogu da provere STVARNE vrednosti (readyAt: null itd.), ne
    // samo "update je pozvan sa ovom tabelom" (za tu proveru vidi bumpItem
    // testove iznad — ovde je bitna sama vrednost jer recall-ova ispravnost
    // ZAVISI od toga da readyAt bude eksplicitno obrisan).
    function makeRecallTx(itemStatus = 'ready', order: Row = makeOrderRow()) {
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: itemStatus,
        version: 1,
        recallCount: 0,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: itemStatus === 'ready' ? 'ready' : 'preparing',
        version: 1,
        readyAt: itemStatus === 'ready' ? new Date() : null,
        tableDisplayNameSnapshot: 'Sto 3',
      };
      const lastSet = new Map<any, Record<string, unknown>>();
      const tx: any = {
        orderRow: order,
        ticketItemRow,
        ticketRow,
        lastSet,
        select: jest.fn(() => ({
          from: jest.fn((table: any) => {
            const rows =
              table === schema.orders
                ? [order]
                : table === schema.productionTicketItems
                  ? [ticketItemRow]
                  : table === schema.productionTickets
                    ? [ticketRow]
                    : [];
            return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
          }),
        })),
        update: jest.fn((table: any) => ({
          set: jest.fn((fields: Record<string, unknown>) => {
            lastSet.set(table, fields);
            return {
              where: jest.fn(() => ({
                returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
              })),
            };
          }),
        })),
        insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      };
      return tx;
    }

    it('recall: ready → preparing, čisti readyAt/ticket.readyAt, upisuje recallReason i beleži istoriju', async () => {
      const tx = makeRecallTx('ready');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);

      const result = await service.recallItem(
        'item-1',
        {
          orderId: 'order-1',
          reason: 'pogrešan bump',
          employeeId: 'emp-1',
        },
        't1'
      );

      expect(db.transaction).toHaveBeenCalledTimes(1);
      const itemSet = tx.lastSet.get(schema.productionTicketItems);
      expect(itemSet).toMatchObject({
        status: 'preparing',
        readyAt: null,
        recallReason: 'pogrešan bump',
      });

      const ticketSet = tx.lastSet.get(schema.productionTickets);
      // Jedina stavka ticket-a (ona koja se recall-uje) je opet 'preparing' →
      // ticket derivira na 'preparing', VIŠE NIJE 'ready' → readyAt mora biti
      // obrisan (null), inače bi sledeći stvarni ready ostao "nevidljiv" jer
      // bi ticket već izgledao ready.
      expect(ticketSet).toMatchObject({ status: 'preparing', readyAt: null });

      expect(tx.update).toHaveBeenCalledWith(schema.orderItems);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(result).toMatchObject({ id: 'order-1' });
    });

    it('odbija recall stavke koja nije ready (npr. preparing)', async () => {
      const tx = makeRecallTx('preparing');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.recallItem('item-1', { orderId: 'order-1' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('odbija recall na zatvorenoj narudžbi', async () => {
      const tx = makeRecallTx('ready', makeOrderRow({ status: 'closed' }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.recallItem('item-1', { orderId: 'order-1' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ne dozvoljava recall narudžbe drugog tenanta (tenant scoping)', async () => {
      const tx = makeRecallTx('ready', makeOrderRow({ tenantId: 't2' }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.recallItem('item-1', { orderId: 'order-1' }, 't1')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('baca NotFoundException kada stavka ne postoji', async () => {
      const tx = makeRecallTx('ready');
      tx.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          const rows = table === schema.orders ? [tx.orderRow ?? makeOrderRow()] : [];
          return { where: jest.fn(() => q(rows)), limit: jest.fn(() => q(rows)) };
        }),
      }));
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await expect(
        service.recallItem('item-missing', { orderId: 'order-1' }, 't1')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('re-arms the exactly-once order:ready detection: nakon recall-a, ticket nije više ready pa naredni bump na ready može ponovo da emituje order:ready', async () => {
      // Ovo je dokumentaciona provera invarijante iz doc-komentara iznad
      // `recallItem`-a: pošto recall postavlja ticket.readyAt na null i
      // ticket.status na 'preparing' (provereno u prvom testu iznad), ticket
      // se ponaša IDENTIČNO svežem tiketu koji tek treba da postane ready —
      // `bumpItem`'s `derivedStatus === 'ready'` provera (vidi njen test
      // "emituje order-ready tačno jednom..." iznad u ovom fajlu) će se
      // ponovo pokrenuti normalno na sledeći stvarni bump, ne ostaje
      // "zauvek već emitovano".
      const tx = makeRecallTx('ready');
      db = makeDb();
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      service = new KdsService(db);
      await service.recallItem('item-1', { orderId: 'order-1' }, 't1');

      const ticketSetAfterRecall = tx.lastSet.get(schema.productionTickets);
      expect(ticketSetAfterRecall.status).toBe('preparing');
      expect(ticketSetAfterRecall.readyAt).toBeNull();
    });
  });

  describe('listItems', () => {
    function makeListDb(rows: Row[], overrides: Partial<any> = {}) {
      db = makeDb({
        selectRows: (table: any) => (table === schema.orderItems ? rows : []),
        ...overrides,
      });
      service = new KdsService(db);
      return db;
    }

    /** Lanci dobijeni iz POSLEDNJEG service poziva (preko select().from()). */
    function lastChain() {
      const from = db.select.mock.results.at(-1).value.from;
      return from.mock.results.at(-1).value;
    }

    it('filtrira po lokaciji i stanici, povezuje sa narudžbom (innerJoin)', async () => {
      const rows = [makeItemRow()];
      makeListDb(rows);

      const result = await service.listItems({
        tenantId: 't1',
        locationId: 'loc-1',
        kitchenStation: 'Kitchen',
      });
      expect(result).toEqual(rows);

      const from = db.select.mock.results[0].value.from;
      expect(from).toHaveBeenCalledWith(schema.orderItems);
      const chain = from.mock.results[0].value;
      expect(chain.innerJoin).toHaveBeenCalledWith(schema.orders, expect.anything());
    });

    it('poziva select sa innerJoin i filtrom lokacije', async () => {
      makeListDb([makeItemRow({ status: 'preparing' })]);

      await service.listItems({
        locationId: 'loc-1',
        status: 'preparing',
        orderId: 'order-1',
        tenantId: 't1',
      });
      expect(db.select).toHaveBeenCalledTimes(1);
      const chain = lastChain();
      expect(chain.where).toHaveBeenCalled();
      expect(chain.innerJoin).toHaveBeenCalled();
    });

    it('klemuje limit na [1, 1000] i offset na >= 0', async () => {
      makeListDb([makeItemRow()]);

      await service.listItems({ tenantId: 't1', locationId: 'loc-1', limit: 9999, offset: -5 });
      let chain = lastChain();
      expect(chain.limit).toHaveBeenLastCalledWith(1000);
      expect(chain.offset).toHaveBeenLastCalledWith(0);

      await service.listItems({ tenantId: 't1', locationId: 'loc-1', limit: 0 });
      chain = lastChain();
      expect(chain.limit).toHaveBeenLastCalledWith(1);
    });

    it('koristi podrazumevani limit 200 kada limit nije prosleđen', async () => {
      makeListDb([makeItemRow()]);
      await service.listItems({ tenantId: 't1', locationId: 'loc-1' });
      expect(lastChain().limit).toHaveBeenCalledWith(200);
    });
  });
});
