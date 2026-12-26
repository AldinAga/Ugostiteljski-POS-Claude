// Production start gate. Returns problems as "VARIABLE: reason" lines; a value is NEVER echoed.
type Env = Record<string, string | undefined>;

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1?\]?)$/i;
const PLACEHOLDER =
  /^(changeme|change-me|dev|test|example|secret|password|xxx+|todo|e2e-local-only)$|change[-_]?me|replace[-_]?me|your[-_]|^<.*>$/i;
// Cloudflare dummy keys: 1x.../2x.../3x... followed by zeros and AA/AB/FF.
const TURNSTILE_TEST = /^[123]x0{10,}[0-9A-Za-z]*$/;
const SECRETS = ['PROXY_IDENTITY_ADMIN_WEB'];
const OFF = /^(|0|false|no|off)$/i;

export const STAGING_SWITCH = 'ADMIN_WEB_ALLOW_INSECURE_STAGING';

function isOn(v: string | undefined): boolean {
  return !OFF.test((v ?? '').trim());
}

// Plain http is allowed only for these exact docker-network host:port pairs (production compose
// api-gw, nginx on the internal edge network). Exact match: no wildcards, suffixes or other ports.
const INTERNAL_HTTP_HOSTS = new Set(['api-gw:8080']);

function isInternalHttp(u: URL): boolean {
  return (
    u.protocol === 'http:' &&
    INTERNAL_HTTP_HOSTS.has(u.host) &&
    !u.username &&
    !u.password &&
    u.pathname === '/' &&
    !u.search &&
    !u.hash
  );
}

function parseUrl(v: string): URL | null {
  try {
    return new URL(v);
  } catch {
    return null;
  }
}

export function productionProblems(env: Env, staging = false): string[] {
  const out: string[] = [];
  const api = env.CLOUD_API_INTERNAL_URL?.trim();
  if (!api) out.push('CLOUD_API_INTERNAL_URL: not set');
  else {
    const u = parseUrl(api);
    if (!u) out.push('CLOUD_API_INTERNAL_URL: not a valid URL');
    else if (!staging && !isInternalHttp(u)) {
      if (LOCAL_HOST.test(u.hostname))
        out.push('CLOUD_API_INTERNAL_URL: points at a local address');
      else if (u.protocol !== 'https:') out.push('CLOUD_API_INTERNAL_URL: must use https');
    }
  }
  for (const k of Object.keys(env)) {
    const v = (env[k] ?? '').trim();
    if (!v) continue;
    if (k.startsWith('NEXT_PUBLIC_')) {
      const u = parseUrl(v);
      if (!staging && u && LOCAL_HOST.test(u.hostname)) out.push(`${k}: points at a local address`);
      if (/MOCK|DEMO|DEV|E2E/.test(k) && isOn(v)) out.push(`${k}: dev/test switch is on`);
    }
    if (/TURNSTILE/.test(k) && TURNSTILE_TEST.test(v)) out.push(`${k}: Cloudflare test key`);
    if (/^(COOKIE|SESSION)_.*SECURE/.test(k) && !isOn(v)) out.push(`${k}: Secure cookie is off`);
    if (/^(E2E|E2E_.*|DEMO_.*)$/.test(k)) out.push(`${k}: dev/test switch is set`);
  }
  for (const k of SECRETS) {
    const v = env[k]?.trim();
    if (!v) out.push(`${k}: not set`);
    else if (PLACEHOLDER.test(v)) out.push(`${k}: placeholder/dev value`);
  }
  return out;
}

export function assertProductionConfig(
  env: Env = process.env,
  warn: (m: string) => void = console.warn
): void {
  if (env.NEXT_PHASE === 'phase-production-build') return;
  const prod = [env.NODE_ENV, env.APP_ENV, env.ADMIN_WEB_ENV].some(
    (v) => v?.trim().toLowerCase() === 'production'
  );
  if (!prod) return;
  // Only an explicit '1' or 'true' enables staging; anything else (disabled, no, typos) is off.
  const staging = /^(1|true)$/i.test((env[STAGING_SWITCH] ?? '').trim());
  if (staging)
    warn(`[admin-web] ${STAGING_SWITCH} is on: http and internal addresses are allowed.`);
  const problems = productionProblems(env, staging);
  if (problems.length)
    throw new Error(
      `admin-web refuses to start with unsafe production configuration:\n- ${problems.join('\n- ')}`
    );
}
