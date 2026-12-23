/**
 * DEMO_MAIL_ALLOWLIST caps what a demo tenant may e-mail to one address. It is a staging and demo
 * setting: on a production worker it means a demo environment file was copied over, and it must stop
 * the process instead of waiting to be noticed. cloud-api refuses the same kind of leftovers in
 * production (apps/cloud-api/src/config/production-guard.ts); this is the worker's counterpart.
 *
 * "Production" is NODE_ENV or APP_ENV, as everywhere else: the production compose sets both, and a
 * bare image has NODE_ENV=production baked in by its Dockerfile.
 */
export interface WorkerProductionGuardEnv {
  NODE_ENV?: string;
  APP_ENV?: string;
  DEMO_MAIL_ALLOWLIST?: string;
  DATABASE_URL?: string;
  REDIS_URL?: string;
  REDIS_HOST?: string;
  REDIS_PASSWORD?: string;
}

// Same list as apps/cloud-api/src/config/production-guard.ts (apps do not import each other).
const PLACEHOLDER_MARKERS = [
  'dev-only',
  'change-in-production',
  'change-me',
  'changeme',
  'replace-me',
  'your-secret',
  'example',
  'ugpos-dev',
  'ugpos-redis',
  'dev-secret',
  'redis-secret',
  'default-password',
  'password',
  'passwort',
  'lozinka',
  'secret-key',
];

function looksLikePlaceholder(value: string): boolean {
  const v = value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
  return PLACEHOLDER_MARKERS.some((m) => v.includes(m));
}

function weakPassword(raw: string): boolean {
  return raw.trim().length < 12 || looksLikePlaceholder(raw);
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '0.0.0.0'];
const isLocalHost = (h: string) => LOCAL_HOSTS.includes(h) || h.endsWith('.localhost');
const bareHost = (h: string) => h.replace(/^\[|\]$/g, '').toLowerCase();

function parsedUrl(raw: string | undefined): URL | 'invalid' | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw);
  } catch {
    return 'invalid';
  }
}

/** The last value of a query parameter, the way pg reads it (later wins). */
function lastParam(url: URL, ...names: string[]): string | undefined {
  let found: string | undefined;
  url.searchParams.forEach((value, key) => {
    if (names.includes(key)) found = value;
  });
  return found;
}

/**
 * Names (never values) of the dev/test settings a production worker must not carry.
 * PostgreSQL: pg lets ?host=, ?dbname=, ?database= and ?password= override the URL (last wins) and
 * sends an empty host to PGHOST or localhost. Redis: this worker (config/index.ts) reads only the
 * URL's hostname and password and takes the rest from REDIS_HOST (default localhost) and
 * REDIS_PASSWORD, so a URL with an empty host is judged by REDIS_HOST.
 */
export function findWeakWorkerProductionSettings(env: WorkerProductionGuardEnv): string[] {
  const bad: string[] = [];
  const db = parsedUrl(env.DATABASE_URL);
  if (db === 'invalid') {
    bad.push('DATABASE_URL (not a valid URL)');
  } else if (db) {
    const host = bareHost(lastParam(db, 'host') ?? db.hostname);
    if (!host) bad.push('DATABASE_URL (no host, falls back to PGHOST or localhost)');
    else if (isLocalHost(host)) bad.push('DATABASE_URL (local host)');
    const name = (
      lastParam(db, 'dbname', 'database') ?? decodeURIComponent(db.pathname.replace(/^\//, ''))
    ).toLowerCase();
    if (/(^|[_-])test([_-]|$)/.test(name) || name.includes('_test') || name.startsWith('test')) {
      bad.push('DATABASE_URL (test database)');
    }
    if (weakPassword(lastParam(db, 'password') ?? decodeURIComponent(db.password))) {
      bad.push('DATABASE_URL (weak or empty password)');
    }
  }

  const redis = parsedUrl(env.REDIS_URL);
  if (redis === 'invalid') {
    bad.push('REDIS_URL (not a valid URL)');
  } else if (redis) {
    const host = bareHost(redis.hostname || env.REDIS_HOST || 'localhost');
    if (isLocalHost(host)) bad.push('REDIS_URL (local host)');
    // The worker uses the URL's password and falls back to REDIS_PASSWORD (config/index.ts).
    const pw = decodeURIComponent(redis.password) || env.REDIS_PASSWORD || '';
    if (!pw) bad.push('REDIS_URL (no password)');
    else if (weakPassword(pw)) bad.push('REDIS_URL (weak password)');
  } else {
    // No URL: the worker would use REDIS_HOST, whose default is localhost, with REDIS_PASSWORD.
    const host = bareHost(env.REDIS_HOST ?? 'localhost');
    if (isLocalHost(host)) bad.push('REDIS_URL (unset, falls back to local Redis)');
    if (!env.REDIS_PASSWORD) bad.push('REDIS_PASSWORD (unset)');
    else if (weakPassword(env.REDIS_PASSWORD)) bad.push('REDIS_PASSWORD (weak)');
  }
  return bad;
}
export function assertNoDemoMailInProduction(env: WorkerProductionGuardEnv): void {
  if (env.NODE_ENV !== 'production' && env.APP_ENV !== 'production') return;

  const offending: string[] = [];
  // Any non-blank value counts, valid address or not: an unusable one still marks a demo file.
  if (env.DEMO_MAIL_ALLOWLIST?.trim()) offending.push('DEMO_MAIL_ALLOWLIST (set)');
  offending.push(...findWeakWorkerProductionSettings(env));
  if (offending.length === 0) return;

  throw new Error(
    `Refusing to start: ${offending.join(', ')} with NODE_ENV/APP_ENV=production. ` +
      'These are staging, demo or test settings (demo e-mail allowlist, a local or test database, ' +
      'local or password-less Redis, a weak database password). Replace them in the production environment.'
  );
}
