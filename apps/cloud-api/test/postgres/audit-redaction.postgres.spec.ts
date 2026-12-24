import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AuditService } from '../../src/modules/audit/audit.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/** Audit rows hold response bodies; none of the three read paths may hand back a secret. */
describe('audit log redaction (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let svc: AuditService;
  const SECRETS = [
    'ASSERTION-VALUE',
    'PINHASH-VALUE',
    'PINLOOKUP-VALUE',
    'PWHASH-VALUE',
    'WH-SECRET',
  ];

  beforeAll(async () => {
    db = await getPostgresTestDb();
    svc = new AuditService(db);
    // First use of PGlite applies every migration, far over jest's 5 s hook default.
  }, 600_000);
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function tenant(tag: string) {
    const s = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [t] = await db
      .insert(schema.tenants)
      .values({ name: `T ${s}`, slug: `t-${s}` })
      .returning();
    return t;
  }

  const leaky = {
    assertion: 'ASSERTION-VALUE',
    expiresAt: 'x',
    nested: {
      pinHash: 'PINHASH-VALUE',
      pinLookup: 'PINLOOKUP-VALUE',
      passwordHash: 'PWHASH-VALUE',
    },
    secret: 'WH-SECRET',
    keep: 'visible',
  };

  it('a row written before redaction existed is scrubbed by all three read routes', async () => {
    const t = await tenant('old');
    // Inserted straight into the table: the way every row looked before the write-side fix.
    await db.insert(schema.auditLogs).values({
      tenantId: t.id,
      actorType: 'employee',
      action: 'auth.issue',
      correlationId: 'corr-old',
      after: leaky,
      before: leaky,
    });
    const range = [new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)] as const;
    const outs = [
      JSON.stringify((await svc.findByTenant(t.id)).data),
      JSON.stringify(await svc.findByCorrelationId('corr-old', t.id)),
      JSON.stringify(await svc.exportRange(t.id, ...range)),
    ];
    for (const o of outs) {
      for (const s of SECRETS) expect(o).not.toContain(s);
      expect(o).toContain('visible'); // redaction keeps the fields that are not secret
      expect(o).toContain('auth.issue');
    }
  });

  it('new rows are stored without the secrets', async () => {
    const t = await tenant('new');
    await svc.log({
      tenantId: t.id,
      actorType: 'employee',
      action: 'auth.issue',
      after: leaky,
      metadata: { via: 'mcp', secret: 'WH-SECRET' },
    });
    const [row] = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.tenantId, t.id));
    const stored = JSON.stringify(row);
    for (const s of SECRETS) expect(stored).not.toContain(s);
    expect(stored).toContain('visible');
    expect(stored).toContain('mcp');
  });
});
