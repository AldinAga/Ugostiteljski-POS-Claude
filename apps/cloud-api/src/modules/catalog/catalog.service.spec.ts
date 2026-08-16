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
  const defaultVariantRow: Row = { id: 'v-default', productId: 'prod-1', name: 'Standard', isDefault: true };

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
    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.addVariant('nema', { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('dodaje varijantu sa podrazumevanom cenom kad proizvod vec ima default', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      db.query.productVariants.findFirst.mockResolvedValue(defaultVariantRow);
      const variant = { id: 'v-1', productId: 'prod-1', name: 'Mala', priceDeltaMinor: 0, isDefault: false };
      db.insert.mockReturnValueOnce(makeInsertReturning([variant]));

      const result = await service.addVariant('prod-1', { name: 'Mala' });
      expect(result.name).toBe('Mala');
      expect(result.priceDeltaMinor).toBe(0);
      expect(result.isDefault).toBe(false);
    });

    it('auto-promovishe prvu varijantu kao default kad proizvod nema nijedan', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      db.query.productVariants.findFirst.mockResolvedValue(undefined); // nema default-a
      const promoted = { id: 'v-1', productId: 'prod-1', name: 'Mala', priceDeltaMinor: 0, isDefault: true };
      db.insert.mockReturnValueOnce(makeInsertReturning([promoted]));

      const result = await service.addVariant('prod-1', { name: 'Mala' });
      expect(result.isDefault).toBe(true);
    });

    it('resetuje postojeci default pre nego sto novi postane default', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const variant = { id: 'v-2', productId: 'prod-1', name: 'Velika', priceDeltaMinor: 200, isDefault: true };
      db.update.mockReturnValue({
        set: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })),
      });
      db.insert.mockReturnValueOnce(makeInsertReturning([variant]));

      const result = await service.addVariant('prod-1', { name: 'Velika', isDefault: true });
      expect(db.update).toHaveBeenCalledWith(schema.productVariants);
      expect(result.isDefault).toBe(true);
    });
  });

  describe('updateProduct', () => {
    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.update.mockReturnValueOnce({
        set: () => ({ where: () => ({ returning: jest.fn().mockResolvedValue([]) }) }),
      });
      await expect(service.updateProduct('nema', { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('odbija prebacivanje na kategoriju drugog tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow); // vlasnik = t1
      db.query.categories.findFirst.mockResolvedValue(undefined); // kategorija nije iz t1
      await expect(
        service.updateProduct('prod-1', { categoryId: 'cat-outside' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('assignModifierGroup', () => {
    it('baca NotFoundException kad proizvod ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.assignModifierGroup('nema', 'g1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('baca NotFoundException kad grupa ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      db.query.modifierGroups.findFirst.mockResolvedValue(undefined);
      await expect(service.assignModifierGroup('prod-1', 'g1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('createProduct', () => {
    it('odbija kategoriju drugog tenant-a pri kreiranju', async () => {
      db.query.categories.findFirst.mockResolvedValue(undefined);
      await expect(
        service.createProduct({ tenantId: 't1', name: 'Pizza', basePriceMinor: 1000, categoryId: 'cat-outside' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kreira proizvod kada su reference iz istog tenant-a', async () => {
      db.query.categories.findFirst.mockResolvedValue({ id: 'cat-1', tenantId: 't1' });
      const product = { id: 'p-1', tenantId: 't1', name: 'Pizza', categoryId: 'cat-1' };
      db.insert.mockReturnValueOnce(makeInsertReturning([product]));
      const result = await service.createProduct({ tenantId: 't1', name: 'Pizza', basePriceMinor: 1000, categoryId: 'cat-1' });
      expect(result.categoryId).toBe('cat-1');
    });
  });

  describe('unique conflicts', () => {
    it('mapira unique violation na ConflictException pri kreiranju tax profila', async () => {
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue({ code: '23505' }) })),
      });
      await expect(
        service.createTaxProfile({ tenantId: 't1', code: 'VAT20', name: 'VAT' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('mapira unique violation na ConflictException pri kreiranju kategorije', async () => {
      db.insert.mockReturnValueOnce({
        values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue({ code: '23505' }) })),
      });
      await expect(
        service.createCategory({ tenantId: 't1', code: 'DRINKS', name: 'Drinks' }),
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

      const result = await service.createModifierGroup({ tenantId: 't1', code: 'SIZE', name: 'Size' });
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
        service.createModifierGroup({ tenantId: 't1', code: 'SIZE', name: 'Size' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('upsertPriceList', () => {
    it('radi listu i stavke unutar transakcije', async () => {
      const priceList = { id: 'pl-1', tenantId: 't1', code: 'MAIN', name: 'Main' };
      // Price-list insert chains .values().onConflictDoUpdate().returning().
      const insertList = jest.fn(() => ({
        values: jest.fn(() => ({
          onConflictDoUpdate: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([priceList]) })),
        })),
      }));
      const insertItems = jest.fn(() => makeInsertReturning([{ id: 'pli-1' }]));
      const tx: any = {
        insert: jest.fn((table: any) => (table === schema.priceLists ? insertList() : insertItems())),
        delete: jest.fn().mockReturnValue({ where: jest.fn() }),
      };
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.upsertPriceList({
        tenantId: 't1', code: 'MAIN', name: 'Main',
        items: [{ productId: 'p-1', priceMinor: 500 }],
      });
      expect(db.transaction).toHaveBeenCalled();
      expect(insertList).toHaveBeenCalledTimes(1);
      expect(insertItems).toHaveBeenCalledTimes(1);
      expect(result.id).toBe('pl-1');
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
        id: 'tp-1', tenantId: 't1', code: 'VAT20', name: 'VAT',
        rateBps: 0, rateType: 'standard', isDefault: false, isActive: true,
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([profile]));

      const result = await service.createTaxProfile({ tenantId: 't1', code: 'VAT20', name: 'VAT' });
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
        id: 'c-1', tenantId: 't1', code: 'DRINKS', name: 'Drinks',
        displayOrder: 0, isActive: true,
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([category]));

      const result = await service.createCategory({ tenantId: 't1', code: 'DRINKS', name: 'Drinks' });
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

  describe('getProduct / getProductByTenant', () => {
    it('getProduct baca NotFoundException kad proizvod ne postoji', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.getProduct('nema')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('getProduct vraca proizvod sa relacijama', async () => {
      db.query.products.findFirst.mockResolvedValue(productRow);
      const result = await service.getProduct('prod-1');
      expect(result).toBe(productRow);
    });

    it('getProductByTenant baca NotFoundException kad proizvod nije iz tog tenant-a', async () => {
      db.query.products.findFirst.mockResolvedValue(undefined);
      await expect(service.getProductByTenant('prod-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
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
        service.updateProduct('prod-1', { taxProfileId: 'tp-outside' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('azurira dozvoljena polja i postavlja updatedAt', async () => {
      const updated: Row = { id: 'prod-1', name: 'Pizza Nova', basePriceMinor: 1200 };
      db.update.mockReturnValue({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([updated]) })),
        })),
      });

      const result = await service.updateProduct('prod-1', { name: 'Pizza Nova', basePriceMinor: 1200 });
      expect(result).toBe(updated);
      expect(db.update).toHaveBeenCalledWith(schema.products);
    });
  });

  describe('createProduct', () => {
    it('odbija tax profile drugog tenant-a pri kreiranju', async () => {
      db.query.taxProfiles.findFirst.mockResolvedValue(undefined);
      await expect(
        service.createProduct({ tenantId: 't1', name: 'Pizza', basePriceMinor: 1000, taxProfileId: 'tp-outside' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kreiara proizvod kada su reference iz istog tenant-a', async () => {
      db.query.categories.findFirst.mockResolvedValue({ id: 'cat-1', tenantId: 't1' });
      db.query.taxProfiles.findFirst.mockResolvedValue({ id: 'tp-1', tenantId: 't1' });
      const product: Row = { id: 'p-1', tenantId: 't1', name: 'Pizza', categoryId: 'cat-1', taxProfileId: 'tp-1', currency: 'RSD', status: 'active' };
      db.insert.mockReturnValueOnce(makeInsertReturning([product]));

      const result = await service.createProduct({
        tenantId: 't1', name: 'Pizza', basePriceMinor: 1000, categoryId: 'cat-1', taxProfileId: 'tp-1',
      });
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

      const result = await service.assignModifierGroup('prod-1', 'g1');
      expect(result).toEqual(link);
      expect(db.insert).toHaveBeenCalledWith(schema.productModifierGroups);
    });
  });

  describe('createModifierGroup sa modifierima', () => {
    it('insertuje modifiere kada su prosledjeni', async () => {
      const group: Row = { id: 'g-1', tenantId: 't1', code: 'SIZE', name: 'Size' };
      const tx: any = {
        insert: jest.fn((table: any) =>
          table === schema.modifierGroups ? makeInsertReturning([group]) : makeInsertReturning([]),
        ),
        query: {
          modifierGroups: {
            findFirst: jest.fn().mockResolvedValue({ ...group, modifiers: [{ name: 'M' }] }),
          },
        },
      };
      db.transaction.mockImplementation(async (cb: any) => cb(tx));

      const result = await service.createModifierGroup({
        tenantId: 't1', code: 'SIZE', name: 'Size',
        modifiers: [{ name: 'M', priceDeltaMinor: 100 }],
      });
      expect(result.id).toBe('g-1');
      expect(tx.insert).toHaveBeenCalledWith(schema.modifiers);
      expect(tx.insert).toHaveBeenCalledWith(schema.modifierGroups);
    });
  });
});
