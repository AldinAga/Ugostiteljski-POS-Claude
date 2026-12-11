/**
 * Catalog — e2e (integration) spec.
 *
 * Exercita PRAVI NestJS app sa pravim CatalogModule, pravim ValidationPipe
 * (identična konfiguracija kao u main.ts) i pravim CatalogController, ali sa
 * in-memory bazom koja zamenjuje Drizzle (DRIZZLE_DB), tako da ne postoji
 * zavisnost od stvarnog PostgreSQL servera.
 *
 * In-memory store implementira dovoljno Drizzle query-builder interfejsa da
 * pokrije sve oblike upita koje CatalogService koristi:
 *   - insert(table).values(x)[.returning()]
 *   - insert(table).values(x).onConflictDoUpdate(...).returning()
 *   - update(table).set(x).where(cond)[.returning()]
 *   - select([proj]).from(table).where(cond)[.orderBy().limit().offset()]
 *   - db.query.<table>.findFirst({ where, with })
 *   - db.transaction(cb)
 *
 * Predikati (eq/and) se tumače čitanjem `queryChunks` drizzle SQL objekta —
 * svaki list čvor sadrži jednu kolonu i vrednost.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { ConfigModule } from '@nestjs/config';
import { CatalogModule } from './catalog.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Identifikatori seed-a (stabilni VALIDNI v4 UUID — DTO koristi @IsUUID()
// čiji je podrazumevani "version" upravo '4', pa ne-v4 vrednosti padaju).
// ---------------------------------------------------------------------------
const TENANT = '11111111-1111-4111-8111-111111111111';
const TENANT_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
/** Validan v4 UUID koji NIJE u in-memory bazi (za negativne slučajeve). */
const UNKNOWN = '88888888-8888-4888-8888-888888888888';

// ---------------------------------------------------------------------------
// Drizzle SQL predikat parser (eq / and)
// ---------------------------------------------------------------------------
function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
}
function isColumnChunk(c: any): boolean {
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.name === 'string' &&
    !!c.table &&
    !('value' in c) &&
    !Array.isArray(c.queryChunks)
  );
}
function isParamChunk(c: any): boolean {
  return !!c && typeof c === 'object' && c.constructor?.name === 'Param';
}
function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}

interface Constraint {
  col: string;
  op: 'eq' | 'in';
  values: any[];
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    let isIn = false;
    const values: any[] = [];
    for (const chunk of node.queryChunks) {
      if (Array.isArray(chunk)) {
        // inArray(col, ids): drizzle puts the bound ids in one array chunk.
        isIn = true;
        for (const p of chunk) if (isParamChunk(p)) values.push(p.value);
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, op: isIn ? 'in' : 'eq', values });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  const actual = row[c.col];
  if (c.op === 'in') return c.values.includes(actual);
  return c.values.length > 0 && c.values[0] === actual;
}

const PG_UNIQUE_VIOLATION = '23505';

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store
// ---------------------------------------------------------------------------
function createStore() {
  const data = new Map<any, Row[]>();

  const matching = (table: any, cond: any): Row[] => {
    const rows = data.get(table) ?? [];
    if (cond === undefined) return rows.slice();
    const cs = collectConstraints(cond);
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const thenable = (rows: Row[]): any => {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      returning: () => Promise.resolve(rows),
    };
  };

  // (tenantId, code) su jedinstveni za taxProfiles, categories, modifierGroups,
  // priceLists. Proveri pre inserta da bi se mapirao na 409 ConflictException.
  const assertUniqueTenantCode = (table: any, payload: Row): void => {
    if (payload.tenantId === undefined || payload.code === undefined) return;
    const clash = (data.get(table) ?? []).find(
      (r) => r.tenantId === payload.tenantId && r.code === payload.code
    );
    if (clash) {
      const e = new Error(`duplicate key value violates unique constraint "${table}"`);
      (e as any).code = PG_UNIQUE_VIOLATION;
      throw e;
    }
  };

  const projectRows = (rows: Row[], projection?: any): Row[] => {
    if (!projection) return rows;
    return rows.map((row) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(projection)) {
        if (isColumnChunk(v)) {
          // select({ id: products.id }): the row's own value, as the real driver returns it.
          out[k] = row[jsColumnName(v)];
        } else if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function') {
          const text = (v as any).queryChunks
            .map((c: any) => (isStringChunk(c) ? c.value.join('') : ''))
            .join(' ');
          if (/\bcount\s*\(/i.test(text)) out[k] = rows.length;
          else out[k] = 0;
        } else {
          out[k] = v;
        }
      }
      return out;
    });
  };

  const selectResult = (table: any, cond: any, projection?: any): any => {
    const rows = matching(table, cond);
    const opts: { limit?: number; offset?: number } = {};
    const resolve = () => {
      let res = projectRows(rows, projection);
      const off = opts.offset ?? 0;
      if (off) res = res.slice(off);
      if (opts.limit !== undefined) res = res.slice(0, opts.limit);
      return res;
    };
    const p = Promise.resolve().then(resolve);
    const q: any = { then: p.then.bind(p), catch: p.catch.bind(p), finally: p.finally.bind(p) };
    q.limit = (n: number) => {
      opts.limit = n;
      return q;
    };
    q.offset = (n: number) => {
      opts.offset = n;
      return q;
    };
    q.orderBy = () => q;
    return q;
  };

  const withRelations = (product: Row | undefined): Row | undefined => {
    if (!product) return product;
    const variants = (data.get(schema.productVariants) ?? []).filter(
      (v) => v.productId === product.id
    );
    const links = (data.get(schema.productModifierGroups) ?? []).filter(
      (l) => l.productId === product.id
    );
    const groups = data.get(schema.modifierGroups) ?? [];
    const modifiers = data.get(schema.modifiers) ?? [];
    return {
      ...product,
      variants,
      productModifierGroups: links.map((l) => ({
        ...l,
        group: {
          ...(groups.find((g) => g.id === l.groupId) ?? {}),
          modifiers: modifiers.filter((m) => m.groupId === l.groupId),
        },
      })),
    };
  };

  const store: any = {
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    transaction: async (cb: (tx: any) => any) => cb(store),

    insert: (table: any) => ({
      values: (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload];

        const doInsert = () => {
          for (const r of rows) {
            assertUniqueTenantCode(table, r);
            const list = data.get(table) ?? [];
            list.push({ ...r });
            data.set(table, list);
          }
          return rows;
        };

        const doUpsert = (opts: { target?: any[]; set?: Record<string, any> }) => {
          const set = opts?.set ?? {};
          const list = data.get(table) ?? [];
          for (const r of rows) {
            const conflict = list.find((existing) =>
              (opts?.target ?? []).every((col: any) => {
                const key = jsColumnName(col);
                return existing[key] === r[key];
              })
            );
            if (conflict) {
              Object.assign(conflict, set);
            } else {
              list.push({ ...r });
              data.set(table, list);
            }
          }
          // Na upsert uvek vraća pobednički red (postojeći ili novi).
          const target = (opts?.target ?? []).map((col: any) => jsColumnName(col));
          const winner =
            list.find((x) =>
              target.length ? target.every((k: string) => x[k] === rows[0]?.[k]) : true
            ) ?? rows[0];
          return winner ? [winner] : rows;
        };

        const onConflictDoUpdate = (opts: { target?: any[]; set?: Record<string, any> }) =>
          thenable(doUpsert(opts));

        // Rezultat `values()` je i thenable i lančivi builder. Izvršavanje je
        // leno — redovi se upisuju tek pri `.returning()` (običan insert) ili
        // `.onConflictDoUpdate().returning()` (upsert). Ako se await-uje bez
        // `returning`, izvrši običan insert.
        return {
          then: (onFulfilled?: any, onRejected?: any) =>
            thenable(doInsert()).then(onFulfilled, onRejected),
          catch: (onRejected?: any) => thenable(doInsert()).catch(onRejected),
          finally: (onFinally?: any) => thenable(doInsert()).finally(onFinally),
          returning: () => Promise.resolve(doInsert()),
          onConflictDoUpdate,
        };
      },
    }),

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const list = data.get(table) ?? [];
          const matched = list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c)));
          for (const r of matched) Object.assign(r, fields);
          return thenable(matched);
        },
      }),
    }),

    select: (projection?: any) => ({
      from: (table: any) => {
        // Joined selects (CatalogService.attachModifierGroups) are NOT evaluated:
        // no join matcher exists here, so they resolve to no rows. Every list
        // therefore comes back with `modifierGroups: []`; the join itself is
        // covered by catalog.service.spec.ts, not by this suite.
        const joined = {
          innerJoin: () => joined,
          leftJoin: () => joined,
          where: () => Promise.resolve([] as Row[]),
        };
        return {
          where: (cond: any) => selectResult(table, cond, projection),
          innerJoin: joined.innerJoin,
          leftJoin: joined.leftJoin,
        };
      },
    }),

    delete: (table: any) => ({
      where: (cond: any) => {
        const list = data.get(table) ?? [];
        const kept = list.filter((r) => !collectConstraints(cond).every((c) => matchRow(r, c)));
        data.set(table, kept);
        return thenable(list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c))));
      },
    }),

    query: {
      products: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.products, { and, eq });
          return withRelations(matching(schema.products, cond)[0]);
        },
      },
      productVariants: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.productVariants, { and, eq });
          return matching(schema.productVariants, cond)[0];
        },
      },
      modifierGroups: {
        findFirst: ({ where, with: withRel }: any) => {
          const cond = where(schema.modifierGroups, { and, eq });
          const group = matching(schema.modifierGroups, cond)[0];
          if (group && withRel?.modifiers) {
            const modifiers = (data.get(schema.modifiers) ?? []).filter(
              (m) => m.groupId === group.id
            );
            return { ...group, modifiers };
          }
          return group;
        },
      },
      categories: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.categories, { and, eq });
          return matching(schema.categories, cond)[0];
        },
      },
      taxProfiles: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.taxProfiles, { and, eq });
          return matching(schema.taxProfiles, cond)[0];
        },
      },
    },
  };

  return store;
}

// ---------------------------------------------------------------------------
// HTTP helper (bez supertest zavisnosti)
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<HTTPRes> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed: any = data;
          try {
            parsed = data ? JSON.parse(data) : undefined;
          } catch {
            /* ostavi raw tekst */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('Catalog — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;
  let taxProfileId: string;
  let categoryId: string;
  let productId: string;

  const BASE = '/api/v1/catalog';

  beforeAll(async () => {
    store = createStore();
    store._seed(schema.taxProfiles, []);
    store._seed(schema.categories, []);
    store._seed(schema.products, []);
    store._seed(schema.productVariants, []);
    store._seed(schema.modifierGroups, []);
    store._seed(schema.modifiers, []);
    store._seed(schema.productModifierGroups, []);
    store._seed(schema.priceLists, []);
    store._seed(schema.priceListItems, []);

    const moduleRef = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        ConfigModule.forRoot({ isGlobal: true }),
        StorageModule,
        CatalogModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    // Identična konfiguracija kao u main.ts.
    // STANDING IN FOR JwtAuthGuard.
    //
    // This harness registers no guards, so nothing sets `request.tenantId`.
    // That did not matter while CatalogService's tenant predicates were
    // CONDITIONAL — worse, `getProductByTenant` and `ensureProduct` INVERTED
    // them (`tenantId ? and(id, tenant) : eq(id)`), so an absent tenant meant a
    // global lookup by id and several cases here were exercising exactly that
    // branch. The predicates are now unconditional, so the harness has to
    // establish a tenant the way the real guard chain does.
    //
    // Deriving it from the header is a TEST convenience. In production
    // JwtAuthGuard sets this from the verified session and TenancyGuard throws
    // when it is absent; the header is never consulted.
    app.use((req: any, _res: any, next: any) => {
      const header = req.headers['x-tenant-id'];
      const resolved = Array.isArray(header) ? header[0] : header;
      req.tenantId = resolved || TENANT;
      // Stands in for JwtAuthGuard marking a QR-guest session (request.guestTableId).
      const guestTable = req.headers['x-test-guest-table'];
      if (guestTable) req.guestTableId = Array.isArray(guestTable) ? guestTable[0] : guestTable;
      next();
    });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    );
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Tax profiles', () => {
    it('POST /tax-profiles — kreira poreski profil sa default vrednostima', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/tax-profiles`, {
        code: 'VAT20',
        name: 'PDV 20%',
        rateBps: 2000,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        tenantId: TENANT,
        code: 'VAT20',
        name: 'PDV 20%',
        rateBps: 2000,
        rateType: 'standard',
        isDefault: false,
        isActive: true,
      });
      taxProfileId = res.body.id;
    });

    it('POST /tax-profiles — dupli (tenant, code) → 409 Conflict', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/tax-profiles`, {
        code: 'VAT20',
        name: 'Duplikat',
      });
      expect(res.status).toBe(409);
    });

    it('POST /tax-profiles — klijent i dalje šalje tenantId → 400 (whitelist)', async () => {
      // CreateTaxProfileDto no longer declares tenantId — the tenant comes
      // from the authenticated request, never the body. A client that still
      // sends one gets 400 from ValidationPipe's forbidNonWhitelisted, for
      // free, before any handler code runs.
      const res = await httpCall(app, 'POST', `${BASE}/tax-profiles`, {
        tenantId: TENANT,
        code: 'VAT10',
        name: 'PDV 10%',
      });
      expect(res.status).toBe(400);
    });

    it('GET /tax-profiles — lista profila za tenant', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/tax-profiles`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(1);
      expect(res.body[0].code).toBe('VAT20');
    });

    it('GET /tax-profiles — drugi tenant ne vidi tude profile', async () => {
      // The tenant is now read from request.tenantId, which this harness's
      // stand-in middleware derives from x-tenant-id (never from the query
      // string — that parameter is gone). Simulating "a different tenant"
      // means presenting as one via the header, not via ?tenantId=.
      const res = await httpCall(app, 'GET', `${BASE}/tax-profiles`, undefined, {
        'x-tenant-id': TENANT_2,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });

  describe('Categories', () => {
    it('POST /categories — kreira kategoriju', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/categories`, {
        code: 'DRINKS',
        name: 'Piće',
        displayOrder: 1,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        tenantId: TENANT,
        code: 'DRINKS',
        name: 'Piće',
        isActive: true,
      });
      categoryId = res.body.id;
    });

    it('POST /categories — dupli (tenant, code) → 409 Conflict', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/categories`, {
        code: 'DRINKS',
        name: 'Duplikat',
      });
      expect(res.status).toBe(409);
    });

    it('GET /categories — lista kategorija sortirana po displayOrder', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/categories`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(1);
    });
  });

  describe('Products', () => {
    it('POST /products — kreira proizvod sa kategorijom i tax profilom iz istog tenanta', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products`, {
        categoryId,
        taxProfileId,
        name: 'Pica Margarita',
        sku: 'PIZZA-M',
        basePriceMinor: 1200,
        kitchenStation: 'Kuhinja',
        preparationMinutes: 15,
        allergens: ['gluten'],
        tags: ['pizza'],
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        tenantId: TENANT,
        categoryId,
        taxProfileId,
        name: 'Pica Margarita',
        sku: 'PIZZA-M',
        basePriceMinor: 1200,
        status: 'active',
        currency: 'RSD',
        isSoldByWeight: false,
        isActive: true,
      });
      productId = res.body.id;
    });

    it('POST /products — odbija kategoriju koja ne pripada tenantu → 400', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products`, {
        categoryId: UNKNOWN,
        name: 'X',
        basePriceMinor: 100,
      });
      expect(res.status).toBe(400);
    });

    it('POST /products — odbija tax profil drugog tenanta → 400', async () => {
      // Presenting as TENANT_2 (via the header the stand-in middleware reads)
      // and referencing TENANT's real taxProfileId — this is what actually
      // exercises assertTaxProfileBelongsToTenant now; a body-supplied
      // tenantId would only prove the whitelist rejects it, not this check.
      const res = await httpCall(
        app,
        'POST',
        `${BASE}/products`,
        { taxProfileId, name: 'X', basePriceMinor: 100 },
        { 'x-tenant-id': TENANT_2 }
      );
      expect(res.status).toBe(400);
    });

    it('POST /products — validacija: bez imena → 400', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products`, {
        basePriceMinor: 100,
      });
      expect(res.status).toBe(400);
    });

    it('POST /products — validacija: negativna cena → 400', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products`, {
        name: 'Negativno',
        basePriceMinor: -5,
      });
      expect(res.status).toBe(400);
    });

    it('GET /products — paginirana lista', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/products?page=1&limit=20`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: [expect.objectContaining({ id: productId })],
        meta: { page: 1, limit: 20, total: 1 },
      });
      // The list attaches modifier groups (empty: this product has no links).
      expect(res.body.data[0].modifierGroups).toEqual([]);
      expect(res.body.data[0].assignedModifierGroupIds).toEqual([]);
    });

    it('GET /products — QR gost ne dobija assignedModifierGroupIds, ostalo ostaje isto', async () => {
      const staff = await httpCall(app, 'GET', `${BASE}/products?page=1&limit=20`);
      const guest = await httpCall(app, 'GET', `${BASE}/products?page=1&limit=20`, undefined, {
        'x-test-guest-table': 'table-1',
      });
      expect(guest.status).toBe(200);
      expect(guest.body.data[0]).not.toHaveProperty('assignedModifierGroupIds');
      const { assignedModifierGroupIds: _staffOnly, ...staffRest } = staff.body.data[0];
      expect(guest.body.data[0]).toEqual(staffRest);
    });

    it('GET /products/:id — vraća proizvod sa varijantama i grupama', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/products/${productId}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(productId);
      expect(res.body.variants).toEqual([]);
      expect(res.body.productModifierGroups).toEqual([]);
    });

    it('GET /products/:id — nepostojeći proizvod → 404', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/products/${UNKNOWN}`);
      expect(res.status).toBe(404);
    });

    it('PUT /products/:id — ažurira dozvoljena polja', async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${productId}`, {
        name: 'Pica Margarita Extra',
        basePriceMinor: 1350,
      });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Pica Margarita Extra');
      expect(res.body.basePriceMinor).toBe(1350);
    });

    it('PUT /products/:id — odbija prebacivanje na kategoriju drugog tenanta → 400', async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${productId}`, {
        categoryId: UNKNOWN,
      });
      expect(res.status).toBe(400);
    });

    it('PUT /products/:id — nepostojeći proizvod → 404', async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${UNKNOWN}`, { name: 'X' });
      expect(res.status).toBe(404);
    });
  });

  describe('Variants', () => {
    it('POST /products/:id/variants — prva varijanta se auto-promoviše u default', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${productId}/variants`, {
        name: 'Standard',
        priceDeltaMinor: 0,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ productId, name: 'Standard', isDefault: true });
    });

    it('POST /products/:id/variants — druga varijanta bez default zastavice ostaje non-default', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${productId}/variants`, {
        name: 'Velika',
        priceDeltaMinor: 300,
      });
      expect(res.status).toBe(201);
      expect(res.body.isDefault).toBe(false);
    });

    it('POST /products/:id/variants — nova default varijanta demotira prethodnu', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${productId}/variants`, {
        name: 'Family',
        priceDeltaMinor: 600,
        isDefault: true,
      });
      expect(res.status).toBe(201);
      expect(res.body.isDefault).toBe(true);

      const variants = store._table(schema.productVariants);
      expect(variants.filter((v: Row) => v.isDefault).length).toBe(1);
      expect(variants.find((v: Row) => v.name === 'Family').isDefault).toBe(true);
    });

    it('POST /products/:id/variants — nepostojeći proizvod → 404', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${UNKNOWN}/variants`, {
        name: 'X',
      });
      expect(res.status).toBe(404);
    });
  });

  describe('Modifier groups', () => {
    let groupId: string;

    it('POST /modifier-groups — kreira grupu sa modifierima u transakciji', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/modifier-groups`, {
        code: 'SIZE',
        name: 'Velicina',
        minSelect: 1,
        maxSelect: 1,
        isRequired: true,
        modifiers: [
          { name: 'Mala', priceDeltaMinor: 0, isDefault: true },
          { name: 'Velika', priceDeltaMinor: 200 },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.code).toBe('SIZE');
      expect(res.body.modifiers).toHaveLength(2);
      groupId = res.body.id;
    });

    it('POST /modifier-groups — dupli (tenant, code) → 409 Conflict', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/modifier-groups`, {
        code: 'SIZE',
        name: 'Duplikat',
      });
      expect(res.status).toBe(409);
    });

    it('POST /products/:id/modifier-groups/:groupId — dodeljuje grupu proizvodu', async () => {
      const res = await httpCall(
        app,
        'POST',
        `${BASE}/products/${productId}/modifier-groups/${groupId}?displayOrder=1`
      );
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ productId, groupId, displayOrder: 1 });
    });

    it('GET /products/:id — proizvod sada uključuje dodeljenu grupu sa modifierima', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/products/${productId}`);
      expect(res.status).toBe(200);
      expect(res.body.productModifierGroups).toHaveLength(1);
      const g = res.body.productModifierGroups[0].group;
      expect(g.code).toBe('SIZE');
      expect(g.modifiers).toHaveLength(2);
    });

    it('POST /products/:id/modifier-groups/:groupId — nepostojeća grupa → 404', async () => {
      const res = await httpCall(
        app,
        'POST',
        `${BASE}/products/${productId}/modifier-groups/${UNKNOWN}`
      );
      expect(res.status).toBe(404);
    });
  });

  describe('Price lists', () => {
    it('POST /price-lists — kreira cenovnik sa stavkama', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/price-lists`, {
        code: 'MAIN',
        name: 'Glavni cenovnik',
        currency: 'RSD',
        items: [{ productId, priceMinor: 1200 }],
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        tenantId: TENANT,
        code: 'MAIN',
        scope: 'location',
        isActive: true,
      });

      const items = store
        ._table(schema.priceListItems)
        .filter((i: Row) => i.priceListId === res.body.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ productId, priceMinor: 1200 });
    });

    it('POST /price-lists — upsert: isti (tenant, code) zamenjuje stavke', async () => {
      const first = await httpCall(app, 'POST', `${BASE}/price-lists`, {
        code: 'MAIN',
        name: 'Glavni cenovnik',
        items: [{ productId, priceMinor: 1200 }],
      });
      const plId = first.body.id;

      const res = await httpCall(app, 'POST', `${BASE}/price-lists`, {
        code: 'MAIN',
        name: 'Glavni cenovnik v2',
        items: [{ productId, priceMinor: 1300 }],
      });
      expect(res.status).toBe(201);
      expect(res.body.id).toBe(plId);

      const items = store._table(schema.priceListItems).filter((i: Row) => i.priceListId === plId);
      expect(items).toHaveLength(1);
      expect(items[0].priceMinor).toBe(1300);
    });
  });
});
