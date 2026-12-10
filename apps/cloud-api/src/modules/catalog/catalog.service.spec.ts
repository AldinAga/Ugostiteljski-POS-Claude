import { CatalogService } from './catalog.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}

describe('CatalogService', () => {
  let db: any;
  let service: CatalogService;

  const productRow: Row = { id: 'prod-1', tenantId: 't1', name: 'Pizza', basePriceMinor: 1000 };
  const defaultVariantRow: Row = {
    id: 'v-default',
    productId: 'prod-1',
    name: 'Standard',
    isDefault: true,
  };

  function makeDb(overrides: Partial<any> = {}) {
    const base: any = {
      insert: jest.fn(),
      update: jest.fn(),
      select: jest.fn(),
      delete: jest.fn(),
      transaction: jest.fn(),
      query: {
        products: { findFirst: jest.fn() },
        modifierGroups: { findFirst: jest.fn() },
        categories: { findFirst: jest.fn() },
        taxProfiles: { findFirst: jest.fn() },
        productVariants: { findFirst: jest.fn() },
      },
      ...overrides,
    };
    return base;
  }

  beforeEach(() => {
    db = makeDb();
    service = new CatalogService(db);
  });

  describe('addVariant', () => {
    // addVariant now runs its default-variant read-then-write logic inside
    // this.db.transaction(...) (closes the concurrent-default race — see
    // catalog.service.ts's addVariant doc comment), so tests drive a `tx`
    // that mirrors `db`'s query/insert/update surface, exactly like the
    // existing createModifierGroup/upsertPriceList transaction tests below.
    function makeTx(overrides: Partial<any> = {}): any {
      return {
        insert: jest.fn(),
        update: jest.fn(),
        query: { productVariants: { findFirst: jest.fn() } },
        ...overrides,
      };
    }

    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.addVariant('nema', { name: 'X' }, 't1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('baca NotFoundException kad proizvod ne pripada datom tenant-u (cross-tenant)', async () => {
      // Simulira scoped lookup koji ne pronalazi proizvod za tudji tenant.
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.addVariant('prod-1', { name: 'X' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('dodaje varijantu za ispravan tenant kada proizvod pripada tom tenant-u', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      const tx = makeTx();
      tx.query.productVariants.findFirst.mockResolvedValue(defaultVariantRow);
      const variant = {
        id: 'v-1',
        productId: 'prod-1',
        name: 'Mala',
        priceDeltaMinor: 0,
        isDefault: false,
      };
      tx.insert.mockReturnValueOnce(makeInsertReturning([variant]));
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.addVariant('prod-1', { name: 'Mala' }, 't1');
      expect(result.name).toBe('Mala');
      expect(result.isDefault).toBe(false);
    });

    it('runs the default-variant read-then-write logic inside a transaction', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const tx = makeTx();
      tx.query.productVariants.findFirst.mockResolvedValue(defaultVariantRow);
      const variant = {
        id: 'v-1',
        productId: 'prod-1',
        name: 'Mala',
        priceDeltaMinor: 0,
        isDefault: false,
      };
      tx.insert.mockReturnValueOnce(makeInsertReturning([variant]));
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      await service.addVariant('prod-1', { name: 'Mala' }, 't1');

      expect(db.transaction).toHaveBeenCalledTimes(1);
      // The default-check read and the variant insert must both run against
      // the transactional client (tx), not the raw db — otherwise the race
      // this fix closes would reopen.
      expect(tx.query.productVariants.findFirst).toHaveBeenCalled();
      expect(tx.insert).toHaveBeenCalledWith(schema.productVariants);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('dodaje varijantu sa podrazumevanom cenom kad proizvod vec ima default', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const tx = makeTx();
      tx.query.productVariants.findFirst.mockResolvedValue(defaultVariantRow);
      const variant = {
        id: 'v-1',
        productId: 'prod-1',
        name: 'Mala',
        priceDeltaMinor: 0,
        isDefault: false,
      };
      tx.insert.mockReturnValueOnce(makeInsertReturning([variant]));
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.addVariant('prod-1', { name: 'Mala' }, 't1');
      expect(result.name).toBe('Mala');
      expect(result.priceDeltaMinor).toBe(0);
      expect(result.isDefault).toBe(false);
    });

    it('auto-promovishe prvu varijantu kao default kad proizvod nema nijedan', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const tx = makeTx();
      tx.query.productVariants.findFirst.mockResolvedValue(undefined); // nema default-a
      const promoted = {
        id: 'v-1',
        productId: 'prod-1',
        name: 'Mala',
        priceDeltaMinor: 0,
        isDefault: true,
      };
      tx.insert.mockReturnValueOnce(makeInsertReturning([promoted]));
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.addVariant('prod-1', { name: 'Mala' }, 't1');
      expect(result.isDefault).toBe(true);
    });

    it('resetuje postojeci default pre nego sto novi postane default', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const variant = {
        id: 'v-2',
        productId: 'prod-1',
        name: 'Velika',
        priceDeltaMinor: 200,
        isDefault: true,
      };
      const tx = makeTx({
        update: jest.fn(() => ({
          set: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })),
        })),
      });
      tx.insert.mockReturnValueOnce(makeInsertReturning([variant]));
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.addVariant('prod-1', { name: 'Velika', isDefault: true }, 't1');
      expect(tx.update).toHaveBeenCalledWith(schema.productVariants);
      expect(result.isDefault).toBe(true);
    });

    it('sekvencijalni pozivi: samo jedna varijanta zavrsi kao default (race zatvoren)', async () => {
      // Simulira dva "konkurentna" (ovde sekvencijalna, jer je transakcija
      // sad atomska po pozivu) addVariant poziva bez eksplicitnog isDefault.
      // Nakon prvog poziva postoji default; drugi poziv to mora da vidi.
      db.query.products.findFirst.mockResolvedValue(productRow);
      let hasDefault = false;

      db.transaction.mockImplementation(async (cb: any) => {
        const tx = makeTx();
        tx.query.productVariants.findFirst.mockImplementation(async () =>
          hasDefault ? defaultVariantRow : undefined
        );
        tx.insert.mockReturnValue(
          makeInsertReturning([
            { id: 'v-x', productId: 'prod-1', name: 'V', isDefault: !hasDefault },
          ])
        );
        const result = await cb(tx);
        if (result.isDefault) hasDefault = true;
        return result;
      });

      const first = await service.addVariant('prod-1', { name: 'Prva' }, 't1');
      const second = await service.addVariant('prod-1', { name: 'Druga' }, 't1');

      expect(first.isDefault).toBe(true);
      expect(second.isDefault).toBe(false);
    });
  });

  describe('updateProduct', () => {
    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.update.mockReturnValueOnce({
        set: () => ({ where: () => ({ returning: jest.fn().mockResolvedValue([]) }) }),
      });
      await expect(service.updateProduct('nema', { name: 'X' }, 't1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('baca NotFoundException kad proizvod ne pripada datom tenant-u (cross-tenant IDOR)', async () => {
      // Scoped lookup (ensureProduct(id, tenantId)) ne pronalazi proizvod za tudji tenant —
      // UPDATE se nikad ne izvrsava za tudji red.
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.updateProduct('prod-1', { name: 'Hack' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('odbija prebacivanje na kategoriju drugog tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      db.query.categories.findFirst.mockResolvedValue(undefined); // kategorija nije iz t1
      await expect(
        service.updateProduct('prod-1', { categoryId: 'cat-outside' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('assignModifierGroup', () => {
    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.assignModifierGroup('nema', 'g1', 0, 't1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('baca NotFoundException kad proizvod ne pripada datom tenant-u (cross-tenant IDOR)', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.assignModifierGroup('prod-1', 'g1', 0, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('baca NotFoundException kad grupa ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      db.query.modifierGroups.findFirst.mockResolvedValue(undefined);
      await expect(service.assignModifierGroup('prod-1', 'g1', 0, 't1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('baca NotFoundException kad grupa pripada drugom tenant-u (cross-tenant IDOR)', async () => {
      // Proizvod pripada t1; grupa postoji ali za drugi tenant, pa scoped lookup ne nadje nista.
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      db.query.modifierGroups.findFirst.mockResolvedValue(undefined);
      await expect(
        service.assignModifierGroup('prod-1', 'g-from-t2', 0, 't1')
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('createProduct', () => {
    it('odbija kategoriju drugog tenant-a pri kreiranju', async () => {
      db.query.categories.findFirst.mockResolvedValue(undefined);
      await expect(
        service.createProduct(
          {
            name: 'Pizza',
            basePriceMinor: 1000,
            categoryId: 'cat-outside',
          },
          't1'
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kreira proizvod kada su reference iz istog tenant-a', async () => {
      db.query.categories.findFirst.mockResolvedValue({ id: 'cat-1', tenantId: 't1' });
      const product = { id: 'p-1', tenantId: 't1', name: 'Pizza', categoryId: 'cat-1' };
      db.insert.mockReturnValueOnce(makeInsertReturning([product]));
      const result = await service.createProduct(
        {
          name: 'Pizza',
          basePriceMinor: 1000,
          categoryId: 'cat-1',
        },
        't1'
      );
      expect(result.categoryId).toBe('cat-1');
    });
  });

  describe('unique conflicts', () => {
    it('mapira unique violation na ConflictException pri kreiranju tax profila', async () => {
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue({ code: '23505' }) })),
      });
      await expect(
        service.createTaxProfile({ code: 'VAT20', name: 'VAT' }, 't1')
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('mapira unique violation na ConflictException pri kreiranju kategorije', async () => {
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue({ code: '23505' }) })),
      });
      await expect(
        service.createCategory({ code: 'DRINKS', name: 'Drinks' }, 't1')
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('createModifierGroup', () => {
    it('radi unutar transakcije', async () => {
      const group = { id: 'g-1', tenantId: 't1', code: 'SIZE', name: 'Size' };
      const tx: any = {
        insert: jest.fn().mockReturnValue(makeInsertReturning([group])),
        query: {
          modifierGroups: {
            findFirst: jest.fn().mockResolvedValue({ ...group, modifiers: [] }),
          },
        },
      };
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.createModifierGroup(
        {
          code: 'SIZE',
          name: 'Size',
        },
        't1'
      );
      expect(db.transaction).toHaveBeenCalled();
      expect(result.id).toBe('g-1');
    });

    it('baca ConflictException na unique violation', async () => {
      const group = { id: 'g-1', tenantId: 't1', code: 'SIZE', name: 'Size' };
      const tx: any = {
        insert: jest.fn().mockReturnValue(makeInsertReturning([group])),
        query: {
          modifierGroups: { findFirst: jest.fn() },
        },
      };
      db.transaction.mockImplementation(async (cb: any) => {
        await cb(tx);
        throw { code: '23505' };
      });
      await expect(
        service.createModifierGroup({ code: 'SIZE', name: 'Size' }, 't1')
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('upsertPriceList', () => {
    it('radi listu i stavke unutar transakcije', async () => {
      const priceList = { id: 'pl-1', tenantId: 't1', code: 'MAIN', name: 'Main' };
      // Price-list insert chains .values().onConflictDoUpdate().returning().
      const insertList = jest.fn(() => ({
        values: jest.fn(() => ({
          onConflictDoUpdate: jest.fn(() => ({
            returning: jest.fn().mockResolvedValue([priceList]),
          })),
        })),
      }));
      const insertItems = jest.fn(() => makeInsertReturning([{ id: 'pli-1' }]));
      const tx: any = {
        insert: jest.fn((table: any) =>
          table === schema.priceLists ? insertList() : insertItems()
        ),
        delete: jest.fn().mockReturnValue({ where: jest.fn() }),
      };
      db.transaction.mockImplementation(async (cb: any) => cb(tx));
      // Tenant ownership check of the item's product (predicates are proven in the postgres tier).
      db.select.mockReturnValue({
        from: () => ({ where: () => Promise.resolve([{ id: 'p-1' }]) }),
      });

      const result = await service.upsertPriceList(
        {
          code: 'MAIN',
          name: 'Main',
          items: [{ productId: 'p-1', priceMinor: 500 }],
        },
        't1'
      );
      expect(db.transaction).toHaveBeenCalled();
      expect(insertList).toHaveBeenCalledTimes(1);
      expect(insertItems).toHaveBeenCalledTimes(1);
      expect(result.id).toBe('pl-1');
    });
  });

  describe('attachModifierGroups', () => {
    // select().from().innerJoin().leftJoin().where() -> rows. The harness ignores predicates,
    // which is why active-filtering is done in code (and asserted here), not in SQL.
    function joinDb(rows: Row[]) {
      const chain: any = {
        from: jest.fn(() => chain),
        innerJoin: jest.fn(() => chain),
        leftJoin: jest.fn(() => chain),
        where: jest.fn(() => Promise.resolve(rows)),
      };
      return makeDb({ select: jest.fn(() => chain) });
    }
    const g = (over: Row = {}) => ({
      id: 'g-milk',
      name: 'Mleko',
      minSelect: 1,
      maxSelect: 1,
      isRequired: true,
      displayOrder: 2,
      isActive: true,
      tenantId: 't1',
      ...over,
    });
    const m = (over: Row = {}) => ({
      id: 'm-oat',
      groupId: 'g-milk',
      name: 'Ovseno',
      priceDeltaMinor: 5000,
      isDefault: false,
      displayOrder: 3,
      isActive: true,
      ...over,
    });

    it('attaches active groups with active modifiers, ordered, using ONE query', async () => {
      db = joinDb([
        { productId: 'p1', linkOrder: 2, group: g(), modifier: m() },
        {
          productId: 'p1',
          linkOrder: 2,
          group: g(),
          modifier: m({
            id: 'm-none',
            name: 'Bez mleka',
            priceDeltaMinor: 0,
            isDefault: true,
            displayOrder: 1,
          }),
        },
        {
          productId: 'p1',
          linkOrder: 1,
          group: g({
            id: 'g-size',
            name: 'Veličina',
            minSelect: 0,
            isRequired: false,
            displayOrder: 1,
          }),
          modifier: m({
            id: 'm-l',
            groupId: 'g-size',
            name: 'Velika',
            priceDeltaMinor: 20000,
            displayOrder: 3,
          }),
        },
      ]);
      service = new CatalogService(db);

      const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);

      expect(db.select).toHaveBeenCalledTimes(1);
      expect(p.modifierGroups.map((x) => x.id)).toEqual(['g-size', 'g-milk']);
      expect(p.modifierGroups[1].modifiers.map((x) => x.name)).toEqual(['Bez mleka', 'Ovseno']);
      expect(p.modifierGroups[1]).toMatchObject({ isRequired: true, minSelect: 1, maxSelect: 1 });
    });

    it('drops inactive groups and inactive modifiers', async () => {
      db = joinDb([
        { productId: 'p1', linkOrder: 1, group: g({ isActive: false }), modifier: m() },
        {
          productId: 'p1',
          linkOrder: 2,
          group: g({ id: 'g-x', name: 'Dodaci' }),
          modifier: m({ id: 'm-off', groupId: 'g-x', isActive: false }),
        },
        {
          productId: 'p1',
          linkOrder: 2,
          group: g({ id: 'g-x', name: 'Dodaci' }),
          modifier: m({ id: 'm-on', groupId: 'g-x' }),
        },
      ]);
      service = new CatalogService(db);

      const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);

      expect(p.modifierGroups.map((x) => x.id)).toEqual(['g-x']);
      expect(p.modifierGroups[0].modifiers.map((x) => x.id)).toEqual(['m-on']);
    });

    it('gives a product without groups an empty list and skips the query for an empty page', async () => {
      db = joinDb([]);
      service = new CatalogService(db);

      const [p] = await service.attachModifierGroups('t1', [{ id: 'p-plain' }]);
      expect(p.modifierGroups).toEqual([]);

      db.select.mockClear();
      expect(await service.attachModifierGroups('t1', [])).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('lists EVERY assigned group id (inactive, empty, all-modifiers-off) while modifierGroups stays the POS view', async () => {
      db = joinDb([
        // active group, active modifier -> shown to the POS and assigned
        {
          productId: 'p1',
          linkOrder: 3,
          group: g({ id: 'g-on' }),
          modifier: m({ groupId: 'g-on' }),
        },
        // inactive group -> hidden from the POS, still assigned
        {
          productId: 'p1',
          linkOrder: 1,
          group: g({ id: 'g-off', isActive: false }),
          modifier: m(),
        },
        // active group without any modifier (left join gives null) -> hidden, still assigned
        { productId: 'p1', linkOrder: 2, group: g({ id: 'g-empty' }), modifier: null },
        // active group whose only modifier is off -> hidden, still assigned
        {
          productId: 'p1',
          linkOrder: 4,
          group: g({ id: 'g-dead' }),
          modifier: m({ id: 'm-dead', groupId: 'g-dead', isActive: false }),
        },
        // a second modifier row of an already seen group must not duplicate the id
        {
          productId: 'p1',
          linkOrder: 3,
          group: g({ id: 'g-on' }),
          modifier: m({ id: 'm-2', groupId: 'g-on' }),
        },
        // another product's link must not leak into p1
        { productId: 'p2', linkOrder: 1, group: g({ id: 'g-other' }), modifier: m() },
      ]);
      service = new CatalogService(db);

      const [p1, p2] = await service.attachModifierGroups('t1', [{ id: 'p1' }, { id: 'p2' }]);

      expect(p1.assignedModifierGroupIds).toEqual(['g-off', 'g-empty', 'g-on', 'g-dead']);
      expect(p1.modifierGroups.map((x) => x.id)).toEqual(['g-on']);
      expect(p2.assignedModifierGroupIds).toEqual(['g-other']);
    });

    it('breaks equal link orders by group displayOrder, like modifierGroups does', async () => {
      db = joinDb([
        { productId: 'p1', linkOrder: 0, group: g({ id: 'g-b', displayOrder: 2 }), modifier: m() },
        { productId: 'p1', linkOrder: 0, group: g({ id: 'g-a', displayOrder: 1 }), modifier: m() },
      ]);
      service = new CatalogService(db);
      const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);
      expect(p.assignedModifierGroupIds).toEqual(['g-a', 'g-b']);
      expect(p.modifierGroups.map((x) => x.id)).toEqual(['g-a', 'g-b']);
    });

    it('gives a product without links an empty assignedModifierGroupIds', async () => {
      db = joinDb([]);
      service = new CatalogService(db);
      const [p] = await service.attachModifierGroups('t1', [{ id: 'p-plain' }]);
      expect(p.assignedModifierGroupIds).toEqual([]);
    });

    it('keeps a group whose only modifiers are inactive out of the list (nothing to choose)', async () => {
      db = joinDb([
        { productId: 'p1', linkOrder: 1, group: g(), modifier: m({ isActive: false }) },
      ]);
      service = new CatalogService(db);
      const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);
      expect(p.modifierGroups).toEqual([]);
    });
  });

  describe('pagination', () => {
    it('primenjuje limit i offset na listProducts', async () => {
      const rows = [{ id: 'p-1' }];
      db.select.mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn().mockReturnValue({
              limit: jest.fn().mockReturnValue({ offset: jest.fn().mockResolvedValue(rows) }),
            }),
          }),
        }),
      });
      const result = await service.listProducts({ tenantId: 't1', limit: 25, offset: 50 });
      expect(result).toEqual(rows);
    });

    it('countProducts vraca ukupan broj', async () => {
      db.select.mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([{ value: 7 }]),
        }),
      });
      const total = await service.countProducts({ tenantId: 't1' });
      expect(total).toBe(7);
    });
  });

  describe('createTaxProfile', () => {
    it('kreiara tax profile sa podrazumevanim vrednostima', async () => {
      const profile: Row = {
        id: 'tp-1',
        tenantId: 't1',
        code: 'VAT20',
        name: 'VAT',
        rateBps: 0,
        rateType: 'standard',
        isDefault: false,
        isActive: true,
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([profile]));

      const result = await service.createTaxProfile({ code: 'VAT20', name: 'VAT' }, 't1');
      expect(result).toEqual(profile);
      expect(db.insert).toHaveBeenCalledWith(schema.taxProfiles);
      expect(result.rateBps).toBe(0);
      expect(result.rateType).toBe('standard');
      expect(result.isDefault).toBe(false);
    });
  });

  describe('listTaxProfiles', () => {
    it('vraca profile sortirane po imenu', async () => {
      const rows: Row[] = [{ id: 'tp-1' }, { id: 'tp-2' }];
      db.select.mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn().mockResolvedValue(rows),
          }),
        }),
      });

      const result = await service.listTaxProfiles('t1');
      expect(result).toEqual(rows);
      expect(db.select).toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalledWith(undefined);
    });
  });

  describe('createCategory', () => {
    it('kreiara kategoriju sa podrazumevanim vrednostima', async () => {
      const category: Row = {
        id: 'c-1',
        tenantId: 't1',
        code: 'DRINKS',
        name: 'Drinks',
        displayOrder: 0,
        isActive: true,
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([category]));

      const result = await service.createCategory(
        {
          code: 'DRINKS',
          name: 'Drinks',
        },
        't1'
      );
      expect(result).toEqual(category);
      expect(db.insert).toHaveBeenCalledWith(schema.categories);
      expect(result.displayOrder).toBe(0);
    });
  });

  describe('listCategories', () => {
    it('vraca kategorije sortirane po displayOrder i imenu', async () => {
      const rows: Row[] = [{ id: 'c-1' }];
      db.select.mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn().mockResolvedValue(rows),
          }),
        }),
      });

      const result = await service.listCategories('t1');
      expect(result).toEqual(rows);
    });
  });

  describe('getProductByTenant', () => {
    it('getProductByTenant baca NotFoundException kad proizvod nije iz tog tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.getProductByTenant('prod-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('getProductByTenant vraca proizvod kada odgovara tenant-u', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const result = await service.getProductByTenant('prod-1', 't1');
      expect(result).toBe(productRow);
    });
  });

  describe('updateProduct', () => {
    it('odbija prebacivanje na tax profile drugog tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      db.query.taxProfiles.findFirst.mockResolvedValue(undefined); // tax profil nije iz t1
      await expect(
        service.updateProduct('prod-1', { taxProfileId: 'tp-outside' }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('azurira dozvoljena polja i postavlja updatedAt', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      const updated: Row = { id: 'prod-1', name: 'Pizza Nova', basePriceMinor: 1200 };
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([updated]) })),
        })),
      });

      const result = await service.updateProduct(
        'prod-1',
        {
          name: 'Pizza Nova',
          basePriceMinor: 1200,
        },
        't1'
      );
      expect(result).toBe(updated);
      expect(db.update).toHaveBeenCalledWith(schema.products);
    });

    it('azurira proizvod kada je prosledjen ispravan (isti) tenant-id', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      const updated: Row = { id: 'prod-1', name: 'Pizza Nova' };
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([updated]) })),
        })),
      });

      const result = await service.updateProduct('prod-1', { name: 'Pizza Nova' }, 't1');
      expect(result).toBe(updated);
    });
  });

  describe('createProduct', () => {
    it('odbija tax profile drugog tenant-a pri kreiranju', async () => {
      db.query.taxProfiles.findFirst.mockResolvedValue(undefined);
      await expect(
        service.createProduct(
          {
            name: 'Pizza',
            basePriceMinor: 1000,
            taxProfileId: 'tp-outside',
          },
          't1'
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kreiara proizvod kada su reference iz istog tenant-a', async () => {
      db.query.categories.findFirst.mockResolvedValue({ id: 'cat-1', tenantId: 't1' });
      db.query.taxProfiles.findFirst.mockResolvedValue({ id: 'tp-1', tenantId: 't1' });
      const product: Row = {
        id: 'p-1',
        tenantId: 't1',
        name: 'Pizza',
        categoryId: 'cat-1',
        taxProfileId: 'tp-1',
        currency: 'RSD',
        status: 'active',
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([product]));

      const result = await service.createProduct(
        {
          name: 'Pizza',
          basePriceMinor: 1000,
          categoryId: 'cat-1',
          taxProfileId: 'tp-1',
        },
        't1'
      );
      expect(result.categoryId).toBe('cat-1');
      expect(result.taxProfileId).toBe('tp-1');
    });
  });

  describe('assignModifierGroup', () => {
    it('dodeljuje grupu proizvodu', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      db.query.modifierGroups.findFirst.mockResolvedValue({ id: 'g1', tenantId: 't1' });
      const link: Row = { productId: 'prod-1', groupId: 'g1', displayOrder: 0 };
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({
          onConflictDoUpdate: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([link]) })),
        })),
      });

      const result = await service.assignModifierGroup('prod-1', 'g1', 0, 't1');
      expect(result).toEqual(link);
      expect(db.insert).toHaveBeenCalledWith(schema.productModifierGroups);
    });

    it('dodeljuje grupu proizvodu kada su proizvod i grupa iz istog (prosledjenog) tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      db.query.modifierGroups.findFirst.mockResolvedValue({ id: 'g1', tenantId: 't1' });
      const link: Row = { productId: 'prod-1', groupId: 'g1', displayOrder: 0 };
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({
          onConflictDoUpdate: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([link]) })),
        })),
      });

      const result = await service.assignModifierGroup('prod-1', 'g1', 0, 't1');
      expect(result).toEqual(link);
    });
  });

  describe('createModifierGroup sa modifierima', () => {
    it('insertuje modifiere kada su prosledjeni', async () => {
      const group: Row = { id: 'g-1', tenantId: 't1', code: 'SIZE', name: 'Size' };
      const tx: any = {
        insert: jest.fn((table: any) =>
          table === schema.modifierGroups ? makeInsertReturning([group]) : makeInsertReturning([])
        ),
        query: {
          modifierGroups: {
            findFirst: jest.fn().mockResolvedValue({ ...group, modifiers: [{ name: 'M' }] }),
          },
        },
      };
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.createModifierGroup(
        {
          code: 'SIZE',
          name: 'Size',
          modifiers: [{ name: 'M', priceDeltaMinor: 100 }],
        },
        't1'
      );
      expect(result.id).toBe('g-1');
      expect(tx.insert).toHaveBeenCalledWith(schema.modifiers);
      expect(tx.insert).toHaveBeenCalledWith(schema.modifierGroups);
    });
  });

  describe('modifier admin (CRUD + unassign)', () => {
    const groupRow = { id: 'g1', tenantId: 't1', name: 'Mleko', minSelect: 0, maxSelect: 2 };
    const emptyDelete = () => ({
      where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
    });

    it('updateModifierGroup: 404 za tudju/nepostojecu grupu', async () => {
      db.query.modifierGroups.findFirst.mockResolvedValue(undefined);
      await expect(service.updateModifierGroup('g1', { name: 'X' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('updateModifierGroup: odbija minSelect > maxSelect', async () => {
      db.query.modifierGroups.findFirst.mockResolvedValue(groupRow);
      await expect(
        service.updateModifierGroup('g1', { minSelect: 3 }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('deleteModifierGroup: 404 kad nijedan red nije obrisan (tuda grupa)', async () => {
      db.delete.mockReturnValue(emptyDelete());
      await expect(service.deleteModifierGroup('g1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('addModifier: 404 kad grupa nije u tenantu, bez upisa', async () => {
      db.query.modifierGroups.findFirst.mockResolvedValue(undefined);
      await expect(service.addModifier('g1', { name: 'Soja' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('updateModifier/deleteModifier: 404 kad modifikator nije u grupi tenanta', async () => {
      const where = jest.fn().mockResolvedValue([]);
      db.select.mockReturnValue({
        from: () => ({ innerJoin: () => ({ where }) }),
      });
      await expect(service.updateModifier('m1', { name: 'X' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(service.deleteModifier('m1', 't2')).rejects.toBeInstanceOf(NotFoundException);
      expect(db.update).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('unassignModifierGroup: 404 za tudji proizvod, a za postojeci je idempotentan', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.unassignModifierGroup('prod-1', 'g1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(db.delete).not.toHaveBeenCalled();

      db.query.products.findFirst.mockResolvedValue(productRow);
      db.delete.mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
      await expect(service.unassignModifierGroup('prod-1', 'g1', 't1')).resolves.toBeUndefined();
      await expect(service.unassignModifierGroup('prod-1', 'g1', 't1')).resolves.toBeUndefined();
    });
  });
});
