import { BadRequestException, NotFoundException, ValidationPipe } from '@nestjs/common';
import * as schema from '../../src/database/schema';
import { CreateProductDto, UpdateProductDto } from '../../src/modules/catalog/catalog.dto';
import { CatalogService } from '../../src/modules/catalog/catalog.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * products.refund_disposition through the catalog API. The pipe is the one main.ts installs: before
 * the DTOs knew the field, its forbidNonWhitelisted turned the article form into a 400.
 */
describe('Product refund disposition via the catalog (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let catalog: CatalogService;
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const validate = (type: any, body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: type } as any);

  beforeAll(async () => {
    db = await getPostgresTestDb();
    catalog = new CatalogService(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function tenant() {
    const suffix = `rd-${crypto.randomUUID()}`;
    const [t] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    return t!.id as string;
  }
  const body = (extra: Record<string, unknown> = {}) => ({
    name: 'Gulas',
    sku: `g-${crypto.randomUUID()}`,
    basePriceMinor: 500,
    ...extra,
  });

  it('the pipe accepts both values on create and update and refuses anything else', async () => {
    for (const v of ['written_off', 'restocked']) {
      await expect(
        validate(CreateProductDto, body({ refundDisposition: v }))
      ).resolves.toMatchObject({
        refundDisposition: v,
      });
      await expect(validate(UpdateProductDto, { refundDisposition: v })).resolves.toMatchObject({
        refundDisposition: v,
      });
    }
    await expect(
      validate(CreateProductDto, body({ refundDisposition: 'thrown_away' }))
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(validate(UpdateProductDto, { refundDisposition: 5 })).rejects.toBeInstanceOf(
      BadRequestException
    );
    // Still no side door: an unrelated unknown field stays a 400.
    await expect(validate(CreateProductDto, body({ nope: 1 }))).rejects.toBeInstanceOf(
      BadRequestException
    );
    // Optional: leaving it out is valid.
    await expect(validate(CreateProductDto, body())).resolves.toBeDefined();
  });

  it('create stores the value, defaults to written_off, and update changes it', async () => {
    const t = await tenant();
    const plain = await catalog.createProduct(body(), t);
    expect(plain.refundDisposition).toBe('written_off');

    const bottled = await catalog.createProduct(body({ refundDisposition: 'restocked' }), t);
    expect(bottled.refundDisposition).toBe('restocked');

    const updated = await catalog.updateProduct(plain.id, { refundDisposition: 'restocked' }, t);
    expect(updated.refundDisposition).toBe('restocked');
    // An update without the field leaves it alone.
    const renamed = await catalog.updateProduct(plain.id, { name: 'Gulas 2' }, t);
    expect(renamed.refundDisposition).toBe('restocked');
  });

  it('GET list and detail return the value', async () => {
    const t = await tenant();
    const p = await catalog.createProduct(body({ refundDisposition: 'restocked' }), t);
    const list = await catalog.listProducts({ tenantId: t });
    expect(list.find((x: any) => x.id === p.id)?.refundDisposition).toBe('restocked');
    const detail = await catalog.getProductByTenant(p.id, t);
    expect(detail.refundDisposition).toBe('restocked');
  });

  it('another tenant cannot change it: 404 and the value stays', async () => {
    const owner = await tenant();
    const intruder = await tenant();
    const p = await catalog.createProduct(body({ refundDisposition: 'restocked' }), owner);

    await expect(
      catalog.updateProduct(p.id, { refundDisposition: 'written_off' }, intruder)
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(catalog.getProductByTenant(p.id, intruder)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect((await catalog.getProductByTenant(p.id, owner)).refundDisposition).toBe('restocked');
  });
});
