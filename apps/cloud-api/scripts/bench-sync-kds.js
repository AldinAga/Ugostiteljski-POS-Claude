#!/usr/bin/env node
/**
 * Measurement script: POST /sync/events (inbox) and KDS board / expo / items on a tenant with a
 * lot of orders. It seeds a SCRATCH database, times the SQL those service methods issue
 * (p50 / p95), prints EXPLAIN (ANALYZE, BUFFERS) for each, and A/B-tests candidate indexes
 * (create -> ANALYZE -> re-measure -> drop). It changes no schema file and writes no migration.
 *
 *   node scripts/bench-sync-kds.js                       # PGlite (in-process, PG 18 - NOT CI's PG 16)
 *   BENCH_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres node scripts/bench-sync-kds.js
 *                                                        # real Postgres: creates and drops its own scratch DB
 *
 * Env: BENCH_ORDERS (default 5000), BENCH_OPEN_PCT (default 2), BENCH_REPS (default 30),
 *      BENCH_STALE_READY=1 (closed orders keep their tickets in 'ready' instead of 'completed' -
 *      a what-if, see docs/perf/sync-kds-index-proposals.md), BENCH_EXPLAIN=0 to skip plans.
 *
 * The SQL below mirrors what drizzle emits from KdsService.getBoard/getExpo/listItems,
 * KdsOfflineSyncService and SyncService.insertInboxRow (columns trimmed to what matters for
 * planning; the real code does `select *`, which is included here).
 */
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const N = Number(process.env.BENCH_ORDERS || 5000);
const OPEN_PCT = Number(process.env.BENCH_OPEN_PCT || 2);
const REPS = Number(process.env.BENCH_REPS || 30);
const STALE = process.env.BENCH_STALE_READY === '1';
const EXPLAIN = process.env.BENCH_EXPLAIN !== '0';

async function connect() {
  const admin = process.env.BENCH_PG_ADMIN_URL;
  if (!admin) {
    const { PGlite } = require('@electric-sql/pglite');
    const d = new PGlite();
    return {
      kind: 'PGlite',
      query: async (sql, p) => (await d.query(sql, p)).rows,
      exec: (sql) => d.exec(sql),
      close: () => d.close(),
    };
  }
  const { Client } = require('pg');
  const a = new Client({ connectionString: admin });
  await a.connect();
  const name = `bench_sync_kds_${Date.now()}`;
  await a.query(`create database ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  const ver = (await c.query('show server_version')).rows[0].server_version;
  return {
    kind: `Postgres ${ver}`,
    query: async (sql, p) => (await c.query(sql, p)).rows,
    exec: (sql) => c.query(sql),
    close: async () => {
      await c.end();
      await a.query(`drop database ${name} with (force)`);
      await a.end();
    },
  };
}

async function migrate(db) {
  const dir = join(__dirname, '..', 'src', 'database', 'migrations');
  const j = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8'));
  for (const e of j.entries) {
    const stmts = readFileSync(join(dir, `${e.tag}.sql`), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of stmts) await db.exec(s);
  }
}

async function seed(db) {
  const ids = { tenant: randomUUID(), le: randomUUID(), loc: randomUUID() };
  await db.query(`insert into tenants (id, name, slug) values ($1, 'Bench', $2)`, [
    ids.tenant,
    'bench-' + Date.now(),
  ]);
  await db
    .query(`insert into legal_entities (id, tenant_id, name) values ($1, $2, 'Bench LE')`, [
      ids.le,
      ids.tenant,
    ])
    .catch(async () => {
      throw new Error('legal_entities insert failed - adjust seed()');
    });
  await db.query(
    `insert into locations (id, tenant_id, legal_entity_id, name, code) values ($1,$2,$3,'Bench','B1')`,
    [ids.loc, ids.tenant, ids.le]
  );
  ids.stations = [];
  for (const code of ['KUHINJA', 'SANK', 'PEKARA']) {
    const id = randomUUID();
    ids.stations.push(id);
    await db.query(
      `insert into kitchen_stations (id, tenant_id, location_id, code, name) values ($1,$2,$3,$4,$4)`,
      [id, ids.tenant, ids.loc, code]
    );
  }
  const t = ids.tenant,
    l = ids.loc;
  // Orders: the first (100-OPEN_PCT)% are closed, the rest alternate sent / in_progress.
  await db.exec(`
    create temp table seed_o as
      select gen_random_uuid() as id, g as n,
             (g <= ${Math.floor((N * (100 - OPEN_PCT)) / 100)}) as closed
      from generate_series(1, ${N}) g;
    insert into orders (id, tenant_id, location_id, order_number, status, opened_at, business_date)
      select id, '${t}', '${l}', n,
             (case when closed then 'closed' when n % 2 = 0 then 'sent' else 'in_progress' end)::order_status,
             now() - ((${N} - n) * interval '1 minute'),
             to_char(now() - ((${N} - n) * interval '1 minute'), 'YYYY-MM-DD')
      from seed_o;
    create temp table seed_oi as
      select gen_random_uuid() as id, o.id as order_id, o.n, o.closed, k as k
      from seed_o o, generate_series(1, 20) k
      where k <= (case when o.n % 10 = 0 then 20 else 3 end);
    insert into order_items (id, order_id, product_name, status, kitchen_station, sent_at, created_at)
      select id, order_id, 'Artikal ' || k,
             (case when closed then 'served' else 'sent' end)::order_item_status,
             (array['KUHINJA','SANK','PEKARA'])[1 + k % 3],
             now() - ((${N} - n) * interval '1 minute'), now() - ((${N} - n) * interval '1 minute')
      from seed_oi;
    create temp table seed_t as
      select gen_random_uuid() as id, o.id as order_id, o.n, o.closed, s as sidx, gen_random_uuid() as round_id
      from seed_o o, generate_series(0, 2) s;
    insert into production_tickets (id, tenant_id, location_id, station_id, source_order_id, source_order_number,
                                    source_round_id, order_type_snapshot, status, sent_at)
      select id, '${t}', '${l}', (array['${ids.stations.join("','")}'])[1 + sidx]::uuid, order_id, n,
             round_id, 'dine_in',
             (case when closed then '${STALE ? 'ready' : 'completed'}' when n % 2 = 0 then 'queued' else 'preparing' end)::production_ticket_status,
             now() - ((${N} - n) * interval '1 minute')
      from seed_t;
    insert into production_ticket_items (production_ticket_id, source_order_item_id, name_snapshot, status, queued_at, ready_at)
      select tk.id, i.id, 'Artikal ' || i.k,
             (case when i.closed then 'completed' when i.n % 2 = 0 then 'queued' else 'preparing' end)::production_ticket_item_status,
             now() - ((${N} - i.n) * interval '1 minute'), null
      from seed_oi i join seed_t tk on tk.order_id = i.order_id and tk.sidx = i.k % 3;
    -- sync inbox: 2 events per order (created + one more), realistic jsonb payload
    insert into sync_inbox_events (tenant_id, event_id, gateway_id, aggregate_type, aggregate_id, event_type, payload, occurred_at)
      select '${t}', 'evt-' || n || '-' || e, 'gw-1', 'order', id::text,
             (array['order.created.offline','order.item_added.offline'])[e],
             jsonb_build_object('clientOrderId', id, 'note', repeat('x', 200)), now()
      from seed_o, generate_series(1, 2) e;
    drop table seed_o; drop table seed_oi; drop table seed_t;
    analyze;
  `);
  ids.inboxRows = N * 2;
  return ids;
}

function pct(a, p) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

async function timeIt(fn, reps = REPS) {
  for (let i = 0; i < 3; i++) await fn(i - 3); // warm-up
  const t = [];
  for (let i = 0; i < reps; i++) {
    const s = performance.now();
    await fn(i);
    t.push(performance.now() - s);
  }
  return { p50: pct(t, 50), p95: pct(t, 95) };
}

const BOARD_T = `array['queued','preparing','partially_ready','ready']::production_ticket_status[]`;

function queries(ids) {
  const [t, l] = [ids.tenant, ids.loc];
  const st = ids.stations[0];
  return {
    // --- KDS board (KdsService.getBoard): 3 dependent selects
    'board.tickets': {
      sql: `select * from production_tickets where station_id = $1 and status = any(${BOARD_T}) and tenant_id = $2`,
      params: [st, t],
    },
    'board.orders': {
      sql: `select * from orders where id = any($1::uuid[])`,
      params: async (db) => [
        (
          await db.query(
            `select source_order_id from production_tickets where station_id=$1 and status = any(${BOARD_T}) and tenant_id=$2`,
            [st, t]
          )
        ).map((r) => r.source_order_id),
      ],
    },
    'board.items': {
      sql: `select * from production_ticket_items where production_ticket_id = any($1::uuid[])`,
      params: async (db) => [
        (
          await db.query(
            `select id from production_tickets where station_id=$1 and status = any(${BOARD_T}) and tenant_id=$2`,
            [st, t]
          )
        ).map((r) => r.id),
      ],
    },
    // --- Expo (getExpo)
    'expo.orders': {
      sql: `select * from orders where location_id = $1 and status = any(array['sent','in_progress']::order_status[]) and tenant_id = $2`,
      params: [l, t],
    },
    'expo.tickets': {
      sql: `select * from production_tickets where source_order_id = any($1::uuid[])`,
      params: async (db) => [
        (
          await db.query(
            `select id from orders where location_id=$1 and status = any(array['sent','in_progress']::order_status[]) and tenant_id=$2`,
            [l, t]
          )
        ).map((r) => r.id),
      ],
    },
    // --- KdsService.listItems (limit 200, default and filtered)
    'items.nofilter': {
      sql: `select * from order_items oi inner join orders o on oi.order_id = o.id where o.location_id = $1 and o.tenant_id = $2 order by oi.sent_at asc, oi.created_at asc limit 200 offset 0`,
      params: [l, t],
    },
    'items.status=sent': {
      sql: `select * from order_items oi inner join orders o on oi.order_id = o.id where o.location_id = $1 and o.tenant_id = $2 and oi.status = 'sent' order by oi.sent_at asc, oi.created_at asc limit 200 offset 0`,
      params: [l, t],
    },
    'items.station': {
      sql: `select * from order_items oi inner join orders o on oi.order_id = o.id where o.location_id = $1 and o.tenant_id = $2 and oi.kitchen_station = 'KUHINJA' and oi.status = 'sent' order by oi.sent_at asc, oi.created_at asc limit 200 offset 0`,
      params: [l, t],
    },
    // --- offline KDS bump lookup (KdsOfflineSyncService)
    'bump.ticketItem': {
      sql: `select pti.id from production_ticket_items pti join production_tickets pt on pti.production_ticket_id = pt.id where pti.source_order_item_id = $1 and pt.tenant_id = $2 and pt.location_id = $3`,
      params: async (db) => [
        (
          await db.query(
            `select source_order_item_id from production_ticket_items offset ${Math.floor(N / 2)} limit 1`
          )
        )[0].source_order_item_id,
        t,
        l,
      ],
    },
    // --- inbox (SyncService.ingestEvent)
    'sync.seen': {
      sql: `select id from sync_inbox_events where tenant_id = $1 and event_id = $2 limit 1`,
      params: [t, `evt-${Math.floor(N / 2)}-1`],
    },
  };
}

async function resolveParams(db, q) {
  return typeof q.params === 'function' ? q.params(db) : q.params;
}

async function measureAll(db, ids, names) {
  const Q = queries(ids);
  const out = {};
  for (const name of names) {
    const q = Q[name];
    if (!q) continue; // composite, measured below
    const p = await resolveParams(db, q);
    out[name] = await timeIt(() => db.query(q.sql, p));
  }
  // composites (always measured: they are cheap and keep the before/after rows comparable)
  out['board.total'] = await timeIt(async () => {
    const tk = await db.query(Q['board.tickets'].sql, Q['board.tickets'].params);
    if (!tk.length) return;
    await db.query(Q['board.orders'].sql, [[...new Set(tk.map((r) => r.source_order_id))]]);
    await db.query(Q['board.items'].sql, [tk.map((r) => r.id)]);
  });
  out['expo.total'] = await timeIt(async () => {
    const o = await db.query(Q['expo.orders'].sql, Q['expo.orders'].params);
    if (o.length) await db.query(Q['expo.tickets'].sql, [o.map((r) => r.id)]);
  });
  // inbox writes: fresh insert and duplicate (conflict) insert
  const ins = `insert into sync_inbox_events (tenant_id, event_id, gateway_id, aggregate_type, aggregate_id, event_type, payload) values ($1,$2,'gw-1','order',$3,'order.created.offline',$4::jsonb) on conflict (tenant_id, event_id) do nothing returning id`;
  const payload = JSON.stringify({ note: 'x'.repeat(200) });
  out['sync.insertFresh'] = await timeIt((i) =>
    db.query(ins, [ids.tenant, `bench-${randomUUID()}`, randomUUID(), payload])
  );
  out['sync.insertDup'] = await timeIt(() =>
    db.query(ins, [ids.tenant, `evt-${Math.floor(N / 2)}-1`, 'x', payload])
  );
  return out;
}

const NAMES = [
  'board.tickets',
  'board.orders',
  'board.items',
  'expo.orders',
  'expo.tickets',
  'items.nofilter',
  'items.status=sent',
  'items.station',
  'bump.ticketItem',
  'sync.seen',
];

async function explainAll(db, ids) {
  const Q = queries(ids);
  const plans = {};
  for (const name of NAMES) {
    const q = Q[name];
    const p = await resolveParams(db, q);
    const rows = await db.query(`explain (analyze, buffers) ${q.sql}`, p);
    plans[name] = rows.map((r) => r['QUERY PLAN']).join('\n');
  }
  return plans;
}

const CANDIDATES = [
  {
    name: 'order_items_sent_idx',
    ddl: `create index order_items_sent_idx on order_items (sent_at, created_at)`,
    affects: ['items.nofilter'],
  },
  {
    name: 'order_items_status_sent_idx',
    ddl: `create index order_items_status_sent_idx on order_items (status, sent_at, created_at)`,
    affects: ['items.status=sent'],
  },
  {
    name: 'order_items_station_status_sent_idx',
    ddl: `create index order_items_station_status_sent_idx on order_items (kitchen_station, status, sent_at, created_at)`,
    affects: ['items.station'],
  },
  {
    name: 'production_tickets_station_active_idx',
    ddl: `create index production_tickets_station_active_idx on production_tickets (station_id) where status in ('queued','preparing','partially_ready','ready')`,
    affects: ['board.tickets', 'board.total'],
  },
  {
    name: 'orders_tenant_location_status_idx',
    ddl: `create index orders_tenant_location_status_idx on orders (tenant_id, location_id, status)`,
    affects: ['expo.orders', 'expo.total'],
  },
];

function row(name, r) {
  return `${name.padEnd(22)} p50 ${r.p50.toFixed(2).padStart(9)} ms   p95 ${r.p95.toFixed(2).padStart(9)} ms`;
}

(async () => {
  const db = await connect();
  console.log(
    `# engine: ${db.kind}; node ${process.version}; ${process.platform} ${require('node:os').cpus()[0].model}`
  );
  console.log(`# orders=${N} open%=${OPEN_PCT} stale_ready=${STALE} reps=${REPS}`);
  await migrate(db);
  const s0 = Date.now();
  const ids = await seed(db);
  const counts = {};
  for (const tb of [
    'orders',
    'order_items',
    'production_tickets',
    'production_ticket_items',
    'sync_inbox_events',
  ])
    counts[tb] = Number((await db.query(`select count(*)::int c from ${tb}`))[0].c);
  console.log(`# seeded in ${((Date.now() - s0) / 1000).toFixed(1)} s:`, JSON.stringify(counts));
  const open = (
    await db.query(
      `select count(*)::int c from production_tickets where station_id=$1 and status = any(${BOARD_T})`,
      [ids.stations[0]]
    )
  )[0].c;
  console.log(`# board-visible tickets on station 1: ${open}`);

  const names = NAMES;
  console.log('\n## BASELINE (existing indexes only)');
  const base = await measureAll(db, ids, names);
  for (const [k, v] of Object.entries(base)) console.log(row(k, v));
  if (EXPLAIN) {
    console.log('\n## EXPLAIN (ANALYZE, BUFFERS) baseline');
    const plans = await explainAll(db, ids);
    for (const [k, v] of Object.entries(plans)) console.log(`\n--- ${k}\n${v}`);
  }

  console.log('\n## CANDIDATE INDEXES (each created alone, ANALYZE, re-measured, dropped)');
  for (const c of CANDIDATES) {
    await db.exec(c.ddl);
    await db.exec('analyze');
    const after = await measureAll(db, ids, c.affects);
    console.log(`\n${c.ddl}`);
    for (const k of c.affects) {
      console.log(
        `  ${k}: before p50 ${base[k].p50.toFixed(2)} / p95 ${base[k].p95.toFixed(2)} ms  ->  after p50 ${after[k].p50.toFixed(2)} / p95 ${after[k].p95.toFixed(2)} ms`
      );
    }
    if (EXPLAIN) {
      const Q = queries(ids);
      for (const k of c.affects.filter((x) => Q[x])) {
        const p = await resolveParams(db, Q[k]);
        const rows = await db.query(`explain (analyze, buffers) ${Q[k].sql}`, p);
        console.log(`  plan ${k}:\n    ` + rows.map((r) => r['QUERY PLAN']).join('\n    '));
      }
    }
    await db.exec(`drop index ${c.name}`);
  }
  await db.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
