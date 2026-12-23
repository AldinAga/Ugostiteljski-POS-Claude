import envSchema from 'env-schema';
import type { Static } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import path from 'path';
import os from 'os';
import fs from 'fs';
import * as util from 'util';

/**
 * What keeps working in hard lock when ENTITLEMENT_HARD_LOCK_ACTIONS is not set. The ONE list:
 * env-schema fills it in as the config value, and components/hard-lock.ts reads it as its own
 * default, so the two cannot drift (they had: a default that lacked kds_bump locked the kitchen
 * on a real expiry in every deployment that did not set the variable).
 */
export const DEFAULT_HARD_LOCK_ACTIONS =
  'close_order,print_receipt,login,logout,refresh_entitlement,subscription_status,health,kds_bump';

const ConfigSchema = Type.Object({
  NODE_ENV: Type.Optional(
    Type.Union([Type.Literal('development'), Type.Literal('production'), Type.Literal('test')], {
      default: 'development',
    })
  ),
  PORT: Type.Number({ default: 3100 }),
  HOST: Type.String({ default: '0.0.0.0' }),
  LOG_LEVEL: Type.Optional(Type.String({ default: 'info' })),
  DATA_DIR: Type.Optional(Type.String()),
  CORS_ORIGINS: Type.Optional(Type.String({ default: 'http://localhost:3000' })),
  DEVICE_ID: Type.Optional(Type.String()),
  SITE_ID: Type.Optional(Type.String()),
  TENANT_ID: Type.Optional(Type.String()),
  LOCATION_ID: Type.Optional(Type.String()),
  // IANA zone of the location. The business day (orders.business_date, the stale-bill rule)
  // turns at local midnight, the same clock cloud-api uses.
  LOCATION_TIMEZONE: Type.Optional(Type.String({ default: 'Europe/Belgrade' })),
  CLOUD_API_URL: Type.Optional(Type.String({ default: 'http://localhost:3000' })),
  // Verifies employee assertions (voids). Normally stored at pairing from cloud-api
  // GET /devices/trust-keys; the env var is the fallback. Never the licence key.
  EMPLOYEE_ASSERTION_PUBLIC_KEY: Type.Optional(Type.String()),
  // The licence comes from Centralni admin (phase 2): this gateway is an on-prem installation
  // of it. CENTRAL_ADMIN_URL is where it activates and refreshes (signed requests);
  // CENTRAL_ADMIN_ROOT_KEYSET is the key set it trusts, pinned at install time -- the output of
  // `GET {CENTRAL_ADMIN_URL}/v1/keys`, as JSON or base64 of it. Without the root key set no
  // licence can be verified and the gateway stays hard-locked (fail closed).
  CENTRAL_ADMIN_URL: Type.Optional(Type.String()),
  CENTRAL_ADMIN_ROOT_KEYSET: Type.Optional(Type.String()),
  // CENTRAL_ADMIN_URL must be https (or localhost). '1' permits plain http to a LAN host --
  // STAGING ONLY (the NAS staging parent); never set it on a restaurant's gateway.
  CENTRAL_ADMIN_ALLOW_INSECURE: Type.Optional(Type.String()),
  // Only read by assertInsecureParentAllowed (parity with cloud-api, which checks it too).
  APP_ENV: Type.Optional(Type.String()),
  // '1' switches on the B3 split-by-item API surface. Skeleton only: with it on the route still
  // issues nothing (see docs/superpowers/specs/2026-12-20-b3-split-by-item-fiscal-draft.md).
  FISCAL_SPLIT_BY_ITEM: Type.Optional(Type.String()),
  // '1' marks a real restaurant's gateway: a 'mock' fiscal profile then never issues documents on a
  // live location. NODE_ENV cannot carry this, the installer writes production on staging boxes too.
  FISCAL_PRODUCTION: Type.Optional(Type.String()),
  LICENCE_HEARTBEAT_INTERVAL_MS: Type.Optional(Type.Number({ default: 300000, minimum: 10000 })),
  ENTITLEMENT_HARD_LOCK_ACTIONS: Type.Optional(Type.String({ default: DEFAULT_HARD_LOCK_ACTIONS })),
  // Outbox -> Cloud sync delivery
  SYNC_ENDPOINT_URL: Type.Optional(Type.String()),
  SYNC_POLL_INTERVAL_MS: Type.Optional(Type.Number({ default: 1000 })),
  SYNC_BATCH_SIZE: Type.Optional(Type.Number({ default: 20 })),
  // There is deliberately no total attempt limit any more: transient failures (WAN, 5xx, 429,
  // 401/404/409 — see OutboxWorker) retry forever with backoff capped at SYNC_RETRY_MAX_MS.
  // Only cloud refusals of the event itself count, and this many dead-letter it.
  SYNC_DEAD_LETTER_AFTER_REJECTIONS: Type.Optional(Type.Number({ default: 3, minimum: 1 })),
  SYNC_RETRY_BASE_MS: Type.Optional(Type.Number({ default: 2000 })),
  SYNC_RETRY_MAX_MS: Type.Optional(Type.Number({ default: 300000 })),
  SYNC_REQUEST_TIMEOUT_MS: Type.Optional(Type.Number({ default: 10000 })),

  // Device heartbeat -> Cloud (POST /devices/:id/heartbeat) — see docs/architecture/
  // deployment-topology.md §8 "Device heartbeat (gateway, POS, KDS)".
  HEARTBEAT_ENDPOINT_URL: Type.Optional(Type.String()),
  // Plaintext device credential issued once at pairing-code redemption
  // (cloud-api DeviceService.redeemPairingCode); required to authenticate heartbeat
  // calls since the Gateway has no tenant JWT. Unset until the device is paired.
  DEVICE_CREDENTIAL: Type.Optional(Type.String()),

  // Built web apps the gateway serves from its own LAN origin (api/app-hosting.ts): the till at
  // /kasa/ and the kitchen screen at /kuhinja/. Unset or missing means that app is not served.
  // Comma-separated DNS names the gateway may be reached by (e.g. kasa.example-restoran.rs), on top
  // of IP literals, localhost and the reserved local suffixes. See api/cloud-proxy.ts (rebinding).
  GATEWAY_HOSTNAMES: Type.Optional(Type.String()),
  POS_WEB_DIST: Type.Optional(Type.String()),
  KDS_WEB_DIST: Type.Optional(Type.String()),

  // INBOUND auth (core/device-auth.ts). Operator/bootstrap token, presented as
  // `X-Gateway-Admin-Token`, that opens the operator page's routes (device list, sync dead
  // letters, linking the gateway once it is linked). It is NOT a general API key. Unset means the
  // admin path is unavailable (fail closed), which is loudly warned about at startup.
  GATEWAY_ADMIN_TOKEN: Type.Optional(Type.String()),
  HEARTBEAT_INTERVAL_MS: Type.Optional(Type.Number({ default: 45000 })),
  HEARTBEAT_REQUEST_TIMEOUT_MS: Type.Optional(Type.Number({ default: 10000 })),

  // Periodic local SQLite snapshot (components/snapshot-worker.ts) — see
  // docs/architecture/deployment-topology.md §7.2 "Periodični secure snapshot
  // važnih lokalnih podataka" and docs/runbooks/local-recovery-procedure.md.
  // SNAPSHOT_DIR defaults to a `snapshots` subdirectory of DATA_DIR; put it on
  // a different disk/volume than DATA_DIR where possible (operator deployment
  // choice, not enforced here) so the snapshot survives a failure of the disk
  // holding the live site-gateway.db.
  SNAPSHOT_DIR: Type.Optional(Type.String()),
  SNAPSHOT_INTERVAL_MS: Type.Optional(Type.Number({ default: 6 * 60 * 60 * 1000 })),
  SNAPSHOT_RETENTION_COUNT: Type.Optional(Type.Number({ default: 14 })),

  // ADR-0021 field-device updates. UPDATE_TRUSTED_PUBLIC_KEY is an Ed25519 public key (base64
  // SPKI DER) — a DIFFERENT keypair than licence signing, since a compromised update-signing
  // key and a compromised licence-signing key should not be the same blast radius. Unset
  // means the update worker stays off, same fail-safe posture as
  // HeartbeatWorker's DEVICE_CREDENTIAL check above.
  UPDATE_TRUSTED_PUBLIC_KEY: Type.Optional(Type.String()),
  UPDATE_CHECK_INTERVAL_MS: Type.Optional(Type.Number({ default: 6 * 60 * 60 * 1000 })),
  UPDATE_REQUEST_TIMEOUT_MS: Type.Optional(Type.Number({ default: 30000 })),
  UPDATE_INSTALLS_ROOT: Type.Optional(Type.String()),
  UPDATE_CURRENT_VERSION: Type.Optional(Type.String({ default: '0.0.0' })),
});

type EnvConfig = Static<typeof ConfigSchema>;

export interface DatabaseConfig {
  filename: string;
  wal: boolean;
}

export type Config = EnvConfig & {
  database: DatabaseConfig;
  corsOrigins: string[];
  dataDir: string;
  /**
   * `CLOUD_API_URL` (trailing slash stripped) plus cloud-api's global route
   * prefix. cloud-api mounts every route -- including /health/live,
   * /sync/events and /devices/:id/heartbeat -- under
   * `api/v1` via `app.setGlobalPrefix('api/v1')` in its own main.ts, with no
   * exceptions. Every consumer here (hard-lock.ts,
   * syncEndpointUrl, heartbeatEndpointUrl below) must build its URL from
   * THIS, not the raw CLOUD_API_URL -- omitting the prefix 404s every one
   * of those calls, which is exactly what silently happened before this
   * field existed: sync/heartbeat/entitlement-refresh/cloud-reachability
   * all built their own un-prefixed URLs by hand and none of them worked.
   */
  cloudApiBaseUrl: string;
  /** Fully-resolved sync endpoint (SYNC_ENDPOINT_URL, or `${cloudApiBaseUrl}/sync/events`). */
  syncEndpointUrl: string;
  /** Fully-resolved heartbeat endpoint (HEARTBEAT_ENDPOINT_URL, or `${cloudApiBaseUrl}/devices/${DEVICE_ID}/heartbeat`). */
  heartbeatEndpointUrl?: string;
  /** Fully-resolved ADR-0021 update-channel endpoint (`${cloudApiBaseUrl}/devices/${DEVICE_ID}/update-channel`). */
  updateChannelEndpointUrl?: string;
  /** Fully-resolved snapshot directory (SNAPSHOT_DIR, or `${dataDir}/snapshots`). */
  snapshotDir: string;
};

function getDefaultDataDir(): string {
  const platform = os.platform();
  const appName = 'ugostiteljski-pos';

  if (platform === 'win32') {
    const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(appData, appName, 'site-gateway');
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', appName, 'site-gateway');
  } else {
    const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    return path.join(xdgData, appName, 'site-gateway');
  }
}

function ensureDataDir(dataDir: string): void {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
}

/**
 * Fails boot on an unusable LOCATION_TIMEZONE (review N6). Without this an invalid IANA name
 * would make every order create and every table lookup throw at runtime instead -- the gateway
 * would start "healthy" and then refuse all table service.
 */
export function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(0));
  } catch {
    throw new Error(
      `LOCATION_TIMEZONE "${timeZone}" is not a valid IANA time zone (e.g. Europe/Belgrade). ` +
        'Set it to the zone of this location in the gateway configuration.'
    );
  }
}

/**
 * The insecure flag permits plain http to Centralni admin so the NAS staging parent (LAN, no
 * TLS) can be reached. On a production box it would let anyone on the restaurant network read
 * the activation code and forge the parent's clock, so the gateway refuses to start with it.
 */
export function assertInsecureParentAllowed(env: {
  NODE_ENV?: string;
  APP_ENV?: string;
  CENTRAL_ADMIN_ALLOW_INSECURE?: string;
}): void {
  // APP_ENV as well as NODE_ENV, the same pair cloud-api checks: a compose file may set either.
  if (
    env.CENTRAL_ADMIN_ALLOW_INSECURE === '1' &&
    (env.NODE_ENV === 'production' || env.APP_ENV === 'production')
  ) {
    throw new Error(
      'CENTRAL_ADMIN_ALLOW_INSECURE=1 is set with NODE_ENV/APP_ENV=production. The flag permits plain ' +
        'http to Centralni admin and is for staging only; remove it and use an https CENTRAL_ADMIN_URL.'
    );
  }
}

/**
 * Public keys of the platform kit's licence test vectors. Their seeds are fixed and published in
 * the kit repository, so anyone can sign a licence these keys verify. Public values, not secrets.
 */
const PUBLIC_TEST_KEYS = new Set([
  'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg', // seed 0..31, key_id test-vector-key
  'Kay64UG8yvCyLhqU000LxzYeUm0L_hLIl5S8kyKWbdc', // seed 32..63, key_id test-vector-key-2
]);
// The kit's own warning: never trust these key ids in production. Catches a regenerated vector
// file (other seeds) as well as a published key under a new name.
const PUBLIC_TEST_KEY_ID = /^test-vector-key/;

/** The keys of a pinned set (JSON or base64 of it, bare or signed); [] when it is not one. */
function pinnedKeys(raw: string): Array<{ key_id?: unknown; public_key?: unknown }> {
  try {
    const text = raw.trim();
    const parsed = JSON.parse(
      text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8')
    );
    const keys = parsed?.payload?.keys ?? parsed?.keys;
    return Array.isArray(keys) ? keys.filter((k) => k && typeof k === 'object') : [];
  } catch {
    return [];
  }
}

/**
 * CENTRAL_ADMIN_ROOT_KEYSET is the licence trust root and the pin is the only anchor the gateway
 * has (nothing is baked in), so it must not be a key whose private half is published. A set that
 * is not parseable is left to parseRootKeySet, which reports it at its own call. Refuses with the
 * variable name only: the value is never put in the message.
 */
export function assertNoPublicTestTrustRoot(env: {
  NODE_ENV?: string;
  APP_ENV?: string;
  FISCAL_PRODUCTION?: string;
  CENTRAL_ADMIN_ROOT_KEYSET?: string;
}): void {
  const production =
    env.NODE_ENV === 'production' || env.APP_ENV === 'production' || env.FISCAL_PRODUCTION === '1';
  if (!production || !env.CENTRAL_ADMIN_ROOT_KEYSET) return;
  const isTest = pinnedKeys(env.CENTRAL_ADMIN_ROOT_KEYSET).some(
    (k) =>
      (typeof k.public_key === 'string' && PUBLIC_TEST_KEYS.has(k.public_key)) ||
      (typeof k.key_id === 'string' && PUBLIC_TEST_KEY_ID.test(k.key_id))
  );
  if (isTest) {
    throw new Error(
      'CENTRAL_ADMIN_ROOT_KEYSET pins a publicly known test key while NODE_ENV/APP_ENV=production ' +
        '(or FISCAL_PRODUCTION=1). Anyone could sign a licence for it. Pin the key set of the ' +
        'production Centralni admin (GET /v1/keys) instead.'
    );
  }
}

/** Only '1' switches the flag on; absent or empty is off; anything else refuses to start. */
export function parseSplitByItem(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false;
  if (raw === '1') return true;
  throw new Error(
    `FISCAL_SPLIT_BY_ITEM=${JSON.stringify(raw)} is not valid. Use 1 to switch it on, or leave it unset.`
  );
}

/**
 * FISCAL_PRODUCTION is fail-open by nature (absent = guard off), so a typo must not pass for "off":
 * only '1' (on) and an absent or empty value (off) are accepted. 'true' or 'yes' on a production
 * server would otherwise silently leave mock profiles unguarded.
 */
export function parseFiscalProduction(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false;
  if (raw === '1') return true;
  throw new Error(
    `FISCAL_PRODUCTION=${JSON.stringify(raw)} is not valid. Use 1 on a production gateway, or leave it unset elsewhere.`
  );
}

// Node's own parser (env-schema 7+ uses the same one); typed loosely because older @types/node lack it.
const parseDotenv = (util as unknown as { parseEnv(text: string): Record<string, string> })
  .parseEnv;

/**
 * The working directory's `.env`, read here (not by env-schema) so a Notepad BOM cannot swallow its
 * first line: parseEnv keeps the BOM in the first key name. A missing file is not an error.
 */
function readDotenv(): Record<string, string> {
  try {
    const text = fs.readFileSync(path.resolve('.env'), 'utf8');
    // Compared by code point: a literal BOM in the source trips no-irregular-whitespace.
    return parseDotenv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

export function loadConfig(): Config {
  // Same as dotenv.config() did under env-schema 6: the .env values go INTO process.env (never over
  // a variable already there, even an empty one). Code outside this file reads process.env directly
  // -- FISCAL_PROFILE_*_API_KEY (http-provider), GATEWAY_PUBLIC_URL (lan-urls), and applyCloudLink's
  // "is CLOUD_API_URL already set" check -- and must keep seeing what the owner wrote in .env.
  for (const [key, value] of Object.entries(readDotenv())) {
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) process.env[key] = value;
  }
  const env = envSchema({ schema: ConfigSchema }) as EnvConfig;
  assertInsecureParentAllowed(env);
  assertNoPublicTestTrustRoot(env);
  parseSplitByItem(env.FISCAL_SPLIT_BY_ITEM);
  parseFiscalProduction(env.FISCAL_PRODUCTION);
  assertValidTimeZone(env.LOCATION_TIMEZONE ?? 'Europe/Belgrade');

  const dataDir = env.DATA_DIR ?? getDefaultDataDir();
  ensureDataDir(dataDir);

  const dbFilename = path.join(dataDir, 'site-gateway.db');
  const cloudApiBaseUrl = `${(env.CLOUD_API_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/api/v1`;

  return {
    ...env,
    dataDir,
    database: {
      filename: dbFilename,
      wal: true,
    },
    corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
    LOG_LEVEL: env.LOG_LEVEL ?? (env.NODE_ENV === 'production' ? 'info' : 'debug'),
    cloudApiBaseUrl,
    syncEndpointUrl: env.SYNC_ENDPOINT_URL ?? `${cloudApiBaseUrl}/sync/events`,
    heartbeatEndpointUrl:
      env.HEARTBEAT_ENDPOINT_URL ??
      (env.DEVICE_ID
        ? `${cloudApiBaseUrl}/devices/${encodeURIComponent(env.DEVICE_ID)}/heartbeat`
        : undefined),
    updateChannelEndpointUrl: env.DEVICE_ID
      ? `${cloudApiBaseUrl}/devices/${encodeURIComponent(env.DEVICE_ID)}/update-channel`
      : undefined,
    snapshotDir: env.SNAPSHOT_DIR ?? path.join(dataDir, 'snapshots'),
  };
}
