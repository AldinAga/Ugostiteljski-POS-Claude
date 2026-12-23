/**
 * Settings that exist only for staging and demos and must never be live on a production API.
 * - LEGACY_PIN_LOGIN_ENABLED=true turns on the employee-code + PIN login, a guessable credential
 *   pair that the gateway-assertion flow replaced.
 * - DEMO_ADMIN_TOKEN switches on internal/demo-tenants, which writes the demo seed with its known
 *   passwords and PINs. The seed itself already refuses to run in production (seed-guard.ts); this
 *   keeps the door shut as well, so an environment file copied from staging stops the process
 *   instead of waiting for someone to call the endpoint.
 *
 * "Production" is the same pair seed-guard.ts checks: APP_ENV or NODE_ENV, because a compose file
 * may set either one. The check runs inside parseConfig, which every start goes through.
 */
export interface ProductionGuardEnv {
  APP_ENV?: string;
  NODE_ENV?: string;
  LEGACY_PIN_LOGIN_ENABLED?: string;
  DEMO_ADMIN_TOKEN?: string;
  DATABASE_URL?: string;
  REDIS_URL?: string;
  JWT_SECRET?: string;
  CSRF_SECRET?: string;
  GUEST_QR_SECRET?: string;
  PIN_LOOKUP_KEY?: string;
}

/**
 * Substrings that mark a value as a placeholder this repo's own files ship with (dev defaults,
 * .env.example, compose files). Compared after lower-casing and turning "_" and spaces into "-", so
 * change_me, CHANGE-ME and ugpos_dev_secret are all caught. Anything that is only SHORT is caught by
 * the length rules instead.
 */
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

export function looksLikePlaceholder(value: string): boolean {
  const v = value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
  return PLACEHOLDER_MARKERS.some((m) => v.includes(m));
}
const MIN_SECRET_LENGTH = 32;

/**
 * Names (never values) of the dev/demo/test settings found in a production environment: a weak or
 * placeholder secret, and a database that is local, a test database, or has a weak password.
 */
export function findWeakProductionSettings(env: ProductionGuardEnv): string[] {
  const bad: string[] = [];
  for (const name of ['JWT_SECRET', 'CSRF_SECRET', 'GUEST_QR_SECRET', 'PIN_LOOKUP_KEY'] as const) {
    const value = env[name];
    // Unset: the source-visible dev fallback would be used (a deploy that sets only NODE_ENV never
    // reached the APP_ENV-only checks), so unset counts as refused too.
    if (value === undefined || value === '') {
      if (name !== 'PIN_LOOKUP_KEY') bad.push(`${name} (unset)`);
      continue;
    }
    if (value.trim().length < MIN_SECRET_LENGTH || looksLikePlaceholder(value)) {
      bad.push(`${name} (weak or placeholder)`);
    }
  }
  bad.push(...weakDatabaseUrl(env.DATABASE_URL));
  bad.push(...weakRedisUrl(env.REDIS_URL));
  return bad;
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '0.0.0.0'];
const isLocalHost = (h: string) => LOCAL_HOSTS.includes(h) || h.endsWith('.localhost');
const bareHost = (h: string) => h.replace(/^\[|\]$/g, '').toLowerCase();

/** The last value of a query parameter, the way both pg and ioredis read it (later wins). */
function lastParam(url: URL, ...names: string[]): string | undefined {
  let found: string | undefined;
  url.searchParams.forEach((value, key) => {
    if (names.includes(key)) found = value;
  });
  return found;
}

/**
 * Redis is optional in the API; a URL that IS set must not be a local or password-less one.
 * ioredis takes the host from the URL's hostname and only falls back to a ?host= query value when
 * the hostname is empty (redis:///0?host=127.0.0.1); with neither it connects to localhost.
 */
export function weakRedisUrl(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return ['REDIS_URL (not a valid URL)'];
  }
  const out: string[] = [];
  const host = bareHost(url.hostname || lastParam(url, 'host') || '');
  if (!host) out.push('REDIS_URL (no host, connects to localhost)');
  else if (isLocalHost(host)) out.push('REDIS_URL (local host)');
  // The URL's own credentials win; a ?password= query value is used only when they are missing.
  const password = decodeURIComponent(url.password) || lastParam(url, 'password') || '';
  if (!password) out.push('REDIS_URL (no password)');
  else if (password.length < 12 || looksLikePlaceholder(password)) {
    out.push('REDIS_URL (weak password)');
  }
  return out;
}

/** Same checks for a PostgreSQL connection string, judged as the pg driver reads it. */
export function weakDatabaseUrl(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const parts = readPgUrl(raw);
  // Not a URL we can read: do not guess, and never echo it.
  if (parts === 'invalid') return ['DATABASE_URL (not a valid URL)'];
  const out: string[] = [];
  const host = bareHost(parts.host);
  if (!host) out.push('DATABASE_URL (no host, falls back to PGHOST or localhost)');
  else if (host.startsWith('/')) out.push('DATABASE_URL (unix socket)');
  else if (isLocalHost(host)) out.push('DATABASE_URL (local host)');
  const dbName = parts.database.toLowerCase();
  if (
    /(^|[_-])test([_-]|$)/.test(dbName) ||
    dbName.includes('_test') ||
    dbName.startsWith('test')
  ) {
    out.push('DATABASE_URL (test database)');
  }
  if (parts.password.length < 12 || looksLikePlaceholder(parts.password)) {
    out.push('DATABASE_URL (weak or empty password)');
  }
  return out;
}

interface PgParts {
  host: string;
  database: string;
  password: string;
}

/**
 * What the pg driver would connect with, read by the same parser pg uses (pg-connection-string,
 * resolved through pg so the version matches): the last duplicate query value wins, ?host= and
 * ?password= override the URL when non-empty, ?database=, ?dbname= and ?hostaddr= are ignored (the
 * database comes from the path), and a socket form carries its own shape. 'invalid' = unreadable.
 */
function readPgUrl(raw: string): PgParts | 'invalid' {
  try {
    if (!raw.trim().startsWith('/')) new URL(raw); // pg's parser would accept garbage as a path
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parse } = require(
      require.resolve('pg-connection-string', { paths: [require.resolve('pg')] })
    ) as { parse: (s: string) => Record<string, string | null | undefined> };
    const cfg = parse(raw.trim());
    return {
      host: String(cfg.host ?? ''),
      database: String(cfg.database ?? ''),
      password: String(cfg.password ?? ''),
    };
  } catch {
    return 'invalid';
  }
}
export function assertNoStagingSettingsInProduction(env: ProductionGuardEnv): void {
  if (env.APP_ENV !== 'production' && env.NODE_ENV !== 'production') return;

  const offending: string[] = [];
  // Case-insensitive on purpose: the app reads only the exact string 'true', and refusing 'TRUE'
  // as well costs nothing in production.
  if (env.LEGACY_PIN_LOGIN_ENABLED?.trim().toLowerCase() === 'true') {
    offending.push('LEGACY_PIN_LOGIN_ENABLED=true');
  }
  // Any non-blank value, however short: a too-short token is still a demo environment file.
  if (env.DEMO_ADMIN_TOKEN?.trim()) {
    offending.push('DEMO_ADMIN_TOKEN (set)');
  }
  offending.push(...findWeakProductionSettings(env));
  if (offending.length === 0) return;

  throw new Error(
    `Refusing to start: ${offending.join(', ')} with APP_ENV/NODE_ENV=production. ` +
      'These are staging, demo or test settings (known demo credentials, guessable PIN login, ' +
      'weak secrets, a local or test database). Replace them in the production environment.'
  );
}
