#!/usr/bin/env node
/*
 * Staticka provera docker-compose.yml bez docker-a i bez npm paketa (mini YAML parser samo za ovaj fajl).
 *   node compose-check.js            proverava docker-compose.yml iz ovog foldera
 * Promenljive okruzenja: COMPOSE_FILE, API_GW_CONF, SPA_CONF (zamena fajlova kopijom sa kvarom, mutacioni test),
 * FAILFAST=1 (staje na prvoj gresci), STRICT_DIGESTS=1 (nezakucan digest postaje greska, inace TODO).
 * Izlaz 1 ako ijedna provera padne. Parser razume ono sto ovaj compose koristi: blokove, liste, flow [..] i {..},
 * sidra (&a), alias (*a) i spajanje (<<). Za sve drugo bacuje gresku, da nepodrzan YAML ne prodje tiho.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const COMPOSE = process.env.COMPOSE_FILE || path.join(HERE, 'docker-compose.yml');
const API_GW_CONF = process.env.API_GW_CONF || path.join(HERE, 'nginx-api-gw.conf');
const SPA_CONF = process.env.SPA_CONF || path.join(HERE, '..', 'docker', 'nginx-spa.conf');

// ---------- mini YAML ----------
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"') i++;
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s:\[{,-]/.test(line[i - 1])) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}
const anchors = {};
function scalar(s) {
  s = s.trim();
  if (s[0] === '"' && s.endsWith('"')) return s.slice(1, -1);
  if (s[0] === "'" && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}
function flow(s) {
  let i = 0;
  const ws = () => {
    while (/\s/.test(s[i] || '')) i++;
  };
  function value() {
    ws();
    if (s[i] === '[') {
      i++;
      const a = [];
      ws();
      while (s[i] !== ']') {
        a.push(value());
        ws();
        if (s[i] === ',') i++;
        ws();
      }
      i++;
      return a;
    }
    if (s[i] === '{') {
      i++;
      const o = {};
      ws();
      while (s[i] !== '}') {
        const k = token(':');
        ws();
        i++; // ':'
        o[k] = value();
        ws();
        if (s[i] === ',') i++;
        ws();
      }
      i++;
      return o;
    }
    if (s[i] === '*') {
      const n = token(',]}');
      return anchors[n.slice(1)];
    }
    return token(',]}');
  }
  function token(stops) {
    ws();
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i];
      let j = i + 1;
      while (s[j] !== q) j++;
      const r = s.slice(i + 1, j);
      i = j + 1;
      return r;
    }
    let j = i;
    while (j < s.length && !stops.includes(s[j])) j++;
    const r = s.slice(i, j).trim();
    i = j;
    return scalar(r);
  }
  return value();
}
function parseValue(raw) {
  raw = raw.trim();
  let anchor = null;
  const am = raw.match(/^&([\w-]+)\s*(.*)$/);
  if (am) {
    anchor = am[1];
    raw = am[2];
  }
  let v;
  if (raw === '') v = undefined;
  else if (raw[0] === '*') v = anchors[raw.slice(1)];
  else if (raw[0] === '[' || raw[0] === '{') v = flow(raw);
  else v = scalar(raw);
  return { v, anchor };
}
function parseYaml(text) {
  const lines = [];
  for (const l of text.split(/\r?\n/)) {
    const s = stripComment(l);
    if (s.trim() === '') continue;
    lines.push({ ind: s.match(/^ */)[0].length, t: s.trim() });
  }
  let p = 0;
  function mergeInto(obj) {
    if (!('<<' in obj)) return obj;
    const src = Array.isArray(obj['<<']) ? obj['<<'] : [obj['<<']];
    delete obj['<<'];
    for (const s of src) for (const k of Object.keys(s || {})) if (!(k in obj)) obj[k] = s[k];
    return obj;
  }
  function block(ind) {
    if (lines[p].t.startsWith('- ') || lines[p].t === '-') {
      const arr = [];
      while (p < lines.length && lines[p].ind === ind && lines[p].t.startsWith('-')) {
        const body = lines[p].t.slice(1).trim();
        if (/^[^'"\[{*&\s-][^:]*:(\s|$)/.test(body) && !/^[^:]*\s/.test(body.split(':')[0])) {
          // "- key: value" pocinje mapu cija su ostala polja uvucena za dva mesta
          lines[p] = { ind: ind + 2, t: body };
          arr.push(block(ind + 2));
        } else {
          arr.push(parseValue(body).v);
          p++;
        }
      }
      return arr;
    }
    const obj = {};
    while (p < lines.length && lines[p].ind === ind) {
      const m = lines[p].t.match(/^("[^"]*"|'[^']*'|[^\s:'"][^:]*?):(?:\s+(.*))?$/);
      if (!m) throw new Error(`YAML red nije podrzan: ${lines[p].t}`);
      const key = scalar(m[1]);
      const { v, anchor } = parseValue(m[2] || '');
      p++;
      let val = v;
      if (v === undefined && p < lines.length && lines[p].ind > ind) val = block(lines[p].ind);
      if (v === undefined && val === undefined) val = null;
      if (val && typeof val === 'object' && !Array.isArray(val)) val = mergeInto(val);
      obj[key] = val;
      if (anchor) anchors[anchor] = val;
    }
    return mergeInto(obj);
  }
  return block(lines[0].ind);
}

// ---------- provere ----------
let failed = 0,
  todo = 0;
const say = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} (a) ${msg}`);
  if (!ok) {
    failed++;
    if (process.env.FAILFAST) process.exit(1);
  }
};
const eq = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const asArr = (x) => (Array.isArray(x) ? x : x ? [x] : []);

const raw = fs.readFileSync(COMPOSE, 'utf8');
const rawNoComments = raw.split(/\r?\n/).map(stripComment).join('\n');
const doc = parseYaml(raw);
const S = doc.services || {};
const names = Object.keys(S);

const EXPECT_SERVICES = [
  'postgres',
  'redis',
  'cloud-api',
  'cloud-worker',
  'api-gw',
  'admin-web',
  'kds-web',
  'guest-web',
  'owner-mobile-web',
  'cloudflared',
];
const EDGE = [
  'cloud-api',
  'api-gw',
  'admin-web',
  'kds-web',
  'guest-web',
  'owner-mobile-web',
  'cloudflared',
];
const DATA = ['postgres', 'redis', 'cloud-api', 'cloud-worker'];
const NODE_SVC = ['cloud-api', 'cloud-worker', 'admin-web'];
const NGINX_SVC = ['api-gw', 'kds-web', 'guest-web', 'owner-mobile-web'];
const CAPDROP_EXEMPT = ['postgres', 'redis'];
const READONLY = ['cloud-api', 'cloud-worker', 'redis', 'cloudflared', ...NGINX_SVC];
const NGINX_CAPS = ['CHOWN', 'SETGID', 'SETUID', 'NET_BIND_SERVICE'];

say(doc.name === 'pos-prod', 'projekat se zove pos-prod');
say(
  eq(names, EXPECT_SERVICES),
  `servisi su tacno: ${EXPECT_SERVICES.join(', ')} (nema pos-web ni site-gateway); nadjeno: ${names.join(', ')}`
);

// zabranjeni kljucevi bilo gde u stablu servisa (hvata i navodnike i flow oblik, jer se gleda parsirano stablo)
const FORBIDDEN_KEYS = [
  'ports',
  'expose',
  'network_mode',
  'privileged',
  'env_file',
  'pid',
  'ipc',
  'devices',
  'cap_add_all',
];
function walk(o, f, trail = '') {
  if (o && typeof o === 'object')
    for (const k of Object.keys(o)) {
      f(k, o[k], trail);
      walk(o[k], f, `${trail}.${k}`);
    }
}
for (const n of names) {
  const hits = [];
  walk(S[n], (k, v, trail) => {
    if (FORBIDDEN_KEYS.includes(k)) hits.push(`${trail}.${k}`.replace(/^\./, ''));
  });
  say(
    hits.length === 0,
    `${n}: nema ${FORBIDDEN_KEYS.slice(0, 7).join('/')}${hits.length ? ' (nadjeno ' + hits.join(',') + ')' : ''}`
  );
  const vols = asArr(S[n].volumes).map(String);
  say(
    vols.every((v) => !v.startsWith('/') && !v.includes('docker.sock')),
    `${n}: nema apsolutnih host montiranja ni docker.sock`
  );
}

for (const n of names) {
  const s = S[n];
  const img = String(s.image || '');
  const tag = img.includes('${')
    ? /\$\{IMAGE_TAG:\?/.test(img)
      ? 'IMAGE_TAG'
      : ''
    : img.split('@')[0].split(':')[1] || '';
  say(
    img !== '' && tag !== '' && tag !== 'latest',
    `${n}: slika ima nepomican tag (nije :latest ni bez taga): ${img.replace(/@sha256:[0-9a-f]+/, '@sha256:..')}`
  );
  if (img.startsWith('pos-'))
    say(s.pull_policy === 'never', `${n}: sopstvena slika ima pull_policy never`);
  else say(s.pull_policy !== 'never', `${n}: javna slika nema pull_policy never`);
  if (!img.startsWith('pos-') && !img.includes('@sha256:')) {
    todo++;
    console.log(`TODO(digest) ${n}: ${img} nije zakucana digest-om`);
  }
  say(s.restart === 'unless-stopped', `${n}: restart je unless-stopped`);
  say(
    Array.isArray(s.healthcheck && s.healthcheck.test) && s.healthcheck.test.length > 1,
    `${n}: ima healthcheck.test`
  );
  say(
    asArr(s.security_opt).includes('no-new-privileges:true'),
    `${n}: security_opt no-new-privileges:true`
  );
  if (!CAPDROP_EXEMPT.includes(n)) say(asArr(s.cap_drop).includes('ALL'), `${n}: cap_drop ALL`);
  const adds = asArr(s.cap_add);
  say(
    NGINX_SVC.includes(n)
      ? adds.length > 0 && adds.every((c) => NGINX_CAPS.includes(c))
      : adds.length === 0,
    `${n}: cap_add ${NGINX_SVC.includes(n) ? 'samo ' + NGINX_CAPS.join('/') : 'prazan'}`
  );
  say(
    !!s.mem_limit && !!s.cpu_shares && !!s.pids_limit,
    `${n}: ima mem_limit, cpu_shares i pids_limit`
  );
  // `cpus:` trazi CFS kvotu koju Synology DSM jezgro nema: compose up pada pri pokretanju (nalaz sa NAS probe).
  say(s.cpus === undefined, `${n}: nema cpus (Synology ga ne podrzava, koristi cpu_shares)`);
  if (READONLY.includes(n)) say(s.read_only === true, `${n}: read_only`);
}
if (process.env.STRICT_DIGESTS && todo)
  say(false, `${todo} slika nije zakucano digest-om (STRICT_DIGESTS)`);

// mreze
const N = doc.networks || {};
const sub = N.edge && N.edge.ipam && N.edge.ipam.config && N.edge.ipam.config[0];
say(
  sub && sub.subnet === '172.30.100.0/24' && sub.ip_range === '172.30.100.128/25',
  'edge: podmreza 172.30.100.0/24 sa ip_range 172.30.100.128/25'
);
say(N.data && N.data.internal === true, 'mreza data je internal: true');
const onNet = (net) =>
  names.filter((n) => {
    const x = S[n].networks;
    return Array.isArray(x) ? x.includes(net) : x && net in x;
  });
say(
  eq(onNet('edge'), EDGE),
  `na edge su tacno: ${EDGE.join(', ')}; nadjeno: ${onNet('edge').join(', ')}`
);
say(
  eq(onNet('data'), DATA),
  `na data su tacno: ${DATA.join(', ')}; nadjeno: ${onNet('data').join(', ')}`
);
const addr = {};
for (const n of names) {
  const e = S[n].networks && !Array.isArray(S[n].networks) && S[n].networks.edge;
  if (e && e.ipv4_address) addr[n] = e.ipv4_address;
}
const ips = Object.values(addr);
say(
  ips.length === EDGE.length && new Set(ips).size === ips.length,
  'svaki edge servis ima fiksnu adresu i adrese su jedinstvene'
);
say(
  ips.every((a) => {
    const m = a.match(/^172\.30\.100\.(\d+)$/);
    return m && +m[1] >= 10 && +m[1] <= 127;
  }),
  'adrese su u 172.30.100.10-127 (van ip_range 128+)'
);
say(addr.cloudflared === '172.30.100.10', 'cloudflared je na .10');
say(!ips.includes('172.30.100.11'), '.11 je rezervisana (nikome dodeljena)');

// zavisnosti
const dep = (n, d) =>
  S[n].depends_on && S[n].depends_on[d] && S[n].depends_on[d].condition === 'service_healthy';
const DEPS = {
  'cloud-api': ['postgres', 'redis'],
  'cloud-worker': ['cloud-api'],
  'api-gw': ['cloud-api'],
  'admin-web': ['api-gw'],
  'kds-web': ['cloud-api'],
  'guest-web': ['cloud-api'],
  'owner-mobile-web': ['cloud-api'],
  cloudflared: ['api-gw', 'admin-web', 'kds-web', 'guest-web', 'owner-mobile-web'],
};
for (const n of Object.keys(DEPS))
  for (const d of DEPS[n]) say(!!dep(n, d), `${n}: depends_on ${d} sa service_healthy`);

// provera okruzenja pre migracije
const ep = (n) => asArr(S[n].entrypoint).join(' ');
say(
  ep('cloud-api').includes(
    'sh /check-env.sh api && node /app/migrate.js && exec node dist/main.js'
  ),
  'cloud-api: check-env.sh api ide pre migrate.js i servera'
);
say(
  ep('cloud-worker').includes('sh /check-env.sh worker && exec node dist/bootstrap.js'),
  'cloud-worker: check-env.sh worker ide pre pokretanja'
);
for (const n of ['cloud-api', 'cloud-worker'])
  say(
    asArr(S[n].volumes).includes('./check-env.sh:/check-env.sh:ro'),
    `${n}: check-env.sh montiran :ro`
  );

// redis
const rc = asArr(S.redis.command).join(' ');
say(
  !/requirepass[ =]/.test(rc.replace(/printf "requirepass %s\\n"/, '')),
  'redis: --requirepass nije u argv (lozinka ide u konfiguraciju na tmpfs)'
);
say(
  /--maxmemory \d+mb/.test(rc) &&
    rc.includes('--maxmemory-policy noeviction') &&
    rc.includes('--appendonly yes'),
  'redis: appendonly, maxmemory uz noeviction'
);

// tajne i vrednosti
const REQUIRED = [
  'POSTGRES_PASSWORD',
  'POS_APP_PASSWORD',
  'REDIS_PASSWORD',
  'JWT_SECRET',
  'CSRF_SECRET',
  'GUEST_QR_SECRET',
  'PIN_LOOKUP_KEY',
  'INTERNAL_JOB_TOKEN',
  'EMPLOYEE_ASSERTION_PRIVATE_KEY',
  'DELIVERY_SECRET_ENCRYPTION_KEY',
  'TUNNEL_TOKEN',
  'IMAGE_TAG',
  'TRUST_PROXY_HOPS',
  'PROXY_IDENTITY_ADMIN_WEB',
  'PROXY_IDENTITY_KDS_WEB',
];
for (const v of REQUIRED)
  say(
    new RegExp('\\$\\{' + v + ':\\?').test(rawNoComments) &&
      !new RegExp('\\$\\{' + v + ':-').test(rawNoComments),
    `${v} je obavezan (:?) i nema podrazumevanu vrednost`
  );
const defaults = [...rawNoComments.matchAll(/\$\{[A-Z_]+:-([^}]*)\}/g)].map((m) => m[1]);
say(
  defaults.every((d) => !/changeme|password|test|dev|secret|admin/i.test(d)),
  'nijedna podrazumevana vrednost (:-) ne lici na slabu lozinku'
);
say(
  !/PROXY_IDENTITY_POS_WEB[A-Z_]*:\?/.test(rawNoComments),
  'PROXY_IDENTITY_POS_WEB* nije obavezan'
);
for (const v of [
  'LEGACY_PIN_LOGIN_ENABLED',
  'DEMO_ADMIN_TOKEN',
  'DEMO_MAIL_ALLOWLIST',
  'CENTRAL_ADMIN_ALLOW_INSECURE',
  'ADMIN_WEB_ALLOW_INSECURE_STAGING',
])
  say(!raw.includes(v), `compose ne sadrzi ${v}`);
say(!/^\s*FISCAL_PRODUCTION\s*:/m.test(rawNoComments), 'compose ne postavlja FISCAL_PRODUCTION');
const api = S['cloud-api'].environment || {};
const wrk = S['cloud-worker'].environment || {};
const E = [
  ['cloud-api NODE_ENV=production', api.NODE_ENV === 'production'],
  ['cloud-api APP_ENV=production', api.APP_ENV === 'production'],
  ['cloud-worker NODE_ENV=production', wrk.NODE_ENV === 'production'],
  ['cloud-worker APP_ENV=production', wrk.APP_ENV === 'production'],
  ['PUBLIC_BASE_URL', api.PUBLIC_BASE_URL === 'https://api-pos.ald1n.com'],
  [
    'CORS_ORIGINS',
    api.CORS_ORIGINS ===
      'https://pos.ald1n.com,https://kuhinja.ald1n.com,https://meni.ald1n.com,https://vlasnik.ald1n.com',
  ],
  [
    'PROXY_IDENTITY_ADMIN_WEB_ORIGIN',
    api.PROXY_IDENTITY_ADMIN_WEB_ORIGIN === 'https://pos.ald1n.com',
  ],
  [
    'PROXY_IDENTITY_KDS_WEB_ORIGIN',
    api.PROXY_IDENTITY_KDS_WEB_ORIGIN === 'https://kuhinja.ald1n.com',
  ],
  ['PROXY_IDENTITY_ENFORCEMENT_ENABLED=true', api.PROXY_IDENTITY_ENFORCEMENT_ENABLED === 'true'],
  ['CENTRAL_ADMIN_URL je https', /^https:\/\//.test(api.CENTRAL_ADMIN_URL || '')],
  [
    'DATABASE_URL koristi pos_app, ne postgres',
    /^postgresql:\/\/pos_app:/.test(api.DATABASE_URL || '') &&
      /^postgresql:\/\/pos_app:/.test(wrk.DATABASE_URL || ''),
  ],
  [
    'REDIS_URL ima lozinku',
    /^redis:\/\/:\$\{REDIS_PASSWORD:\?/.test(api.REDIS_URL || '') &&
      /^redis:\/\/:\$\{REDIS_PASSWORD:\?/.test(wrk.REDIS_URL || ''),
  ],
  [
    'worker: EMAIL/WEBHOOK/PUSH provider su noop',
    wrk.EMAIL_PROVIDER === 'noop' &&
      wrk.WEBHOOK_PROVIDER === 'noop' &&
      wrk.PUSH_PROVIDER === 'noop',
  ],
  [
    'admin-web: CLOUD_API_INTERNAL_URL je api-gw',
    (S['admin-web'].environment || {}).CLOUD_API_INTERNAL_URL === 'http://api-gw:8080',
  ],
];
for (const [m, ok] of E) say(ok, m);

// lanac X-Forwarded-For (TRUST_PROXY_HOPS=1 za sve hostove, README)
const conf = (f) =>
  fs
    .readFileSync(f, 'utf8')
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
const gw = conf(API_GW_CONF);
say(
  /set_real_ip_from 172\.30\.100\.0\/24;/.test(gw) &&
    /real_ip_header X-Forwarded-For;/.test(gw) &&
    /real_ip_recursive on;/.test(gw),
  'api-gw: realip veruje samo podmrezi edge (recursive)'
);
say(
  /proxy_set_header X-Forwarded-For \$remote_addr;/.test(gw) &&
    !/\$proxy_add_x_forwarded_for|\$http_x_forwarded_for/.test(gw),
  'api-gw: X-Forwarded-For se postavlja na jednu adresu ($remote_addr), ne prosledjuje se klijentov'
);
say(
  /location ~\* \^\/api\/v1\/internal\(\/\|\$\) \{\s*return 404;/.test(gw),
  'api-gw: /api/v1/internal/* vraca 404 spolja'
);
say(!/set_real_ip_from (0\.0\.0\.0\/0|::\/0)/.test(gw), 'api-gw: realip ne veruje svima');
const spa = conf(SPA_CONF);

// Zaobilazak blokova. Simulacija nginx-a (pravi nginx ovde nije dostupan): map nad SIROVOM putanjom, zatim regex
// location nad normalizovanom (percent-decode, spojene kose crte, razresene . i ..).
const blocks = (c) =>
  [...c.matchAll(/location ~\* (\S+) \{\s*return 404;/g)].map((m) => new RegExp(m[1], 'i'));
const norm = (u) => path.posix.normalize(decodeURIComponent(u.split(/[?#]/)[0]));
const mapBody = (gw.match(/map \$request_uri \$unsafe_uri \{([\s\S]*?)\n\}/) || [])[1] || '';
const unsafe = /if \(\$unsafe_uri\) \{\s*return 404;/.test(gw)
  ? [...mapBody.matchAll(/"~(\*?)(.*)" 1;/g)].map(
      (m) => new RegExp(m[2].replace(/\\(["\\])/g, '$1'), m[1] ? 'i' : '')
    )
  : [];
const gwDenies = (u) => unsafe.some((r) => r.test(u)) || blocks(gw).some((r) => r.test(norm(u)));
const GW_DENY = [
  '/api/v1/metrics\xa0',
  '/api/v1/metrics',
  '/api/v1/Metrics/',
  '/api/v1/metrics?x=1',
  '/api/v1/%6Detrics',
  '/api/v1//metrics',
  '/api/v1/internal/jobs',
  '/api/v1/central',
  '/api/v1/central/x',
  '/api/v1/%69nternal/jobs',
  '/api/v1/internal/..%2F..%2Fhealth',
  '/api/v1/internal/jobs/%2e%2e/%2e%2e/health',
  '/api/v1/internal/demo-tenants/../../health',
  '/api/v1/x/..%2finternal/jobs',
  '/api/v1/x/%2E%2E/metrics',
  '/api/v1%2Finternal/jobs',
  '/api/v1%5Cinternal',
  '/api/v1\\internal#',
  '/api/v1\\health',
  '/api/v1/health#x',
  '/api/v1/./internal',
  '/api//v1/internal',
  '/api/v1/health/..',
  '/api/v1/health/.?a',
];
const GW_PASS = [
  '/api/v1/health/live',
  '/api/v1/orders?next=%2Fa%2F..',
  '/api/v1/uploads/a.b..c.jpg',
  '/api/v1/metricsx',
  '/api/v1/products/%C5%A1',
  '/healthz',
];
const leaked = GW_DENY.filter((u) => !gwDenies(u));
const refused = GW_PASS.filter(gwDenies);
say(
  leaked.length === 0,
  `api-gw: blokovi i njihovi zaobilasci vracaju 404${leaked.length ? ' (prolazi: ' + leaked.join(' ') + ')' : ''}`
);
say(
  refused.length === 0,
  `api-gw: obicne putanje prolaze${refused.length ? ' (odbijeno: ' + refused.join(' ') + ')' : ''}`
);
// SPA: rewrite menja URI, pa nginx prosledjuje normalizovan $uri; dovoljna je provera nad njim.
const spaBlocks = blocks(spa);
const spaLeaked = [
  '/api/backend/metrics',
  '/api/backend/Metrics',
  '/api/backend/%6Detrics',
  '/api/backend/x/..%2Fmetrics',
  '/api/backend/internal/jobs',
  '/api/backend/central',
].filter((u) => !spaBlocks.some((r) => r.test(norm(u))));
say(
  spaLeaked.length === 0 &&
    !spaBlocks.some((r) => r.test('/api/backend/health')) &&
    /rewrite \^\/api\/backend\//.test(spa),
  `nginx-spa.conf: metrics, internal i central se ne prosledjuju${spaLeaked.length ? ' (prolazi: ' + spaLeaked.join(' ') + ')' : ''}`
);
say(
  !/proxy_set_header\s+X-Forwarded-For/i.test(spa),
  'nginx-spa.conf: ne menja X-Forwarded-For (ni ne dopisuje skok, ni ne prepisuje klijentov): pretpostavka za TRUST_PROXY_HOPS=1'
);

if (todo)
  console.log(
    `TODO(digest): ${todo} slika nije zakucano digest-om (nije greska bez STRICT_DIGESTS=1)`
  );
console.log(failed ? `FAILED: ${failed}` : 'compose-check: sve provere prosle');
process.exit(failed ? 1 : 0);
