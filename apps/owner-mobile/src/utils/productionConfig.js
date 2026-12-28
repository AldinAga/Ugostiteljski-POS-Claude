// CJS/JS namerno: Expo ucitava app.config.ts bez transpajlovanja uvezenih .ts fajlova.
/** @typedef {Record<string, string | undefined>} Env */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;

/** Produkcijski build: EAS profil ili EXPO_PUBLIC_APP_ENV (eas.json production ga postavlja). */
/** @param {Env} env @returns {boolean} */
function isProductionBuild(env) {
  return env.EXPO_PUBLIC_APP_ENV === 'production' || env.EAS_BUILD_PROFILE === 'production';
}

/** Dev/staging/test/demo oznaka kao ceo label ili deo labela razdvojen crticom (api-dev, staging-api, api-test). */
const DEV_TOKENS = new Set([
  'dev',
  'develop',
  'development',
  'staging',
  'stage',
  'stg',
  'test',
  'testing',
  'qa',
  'demo',
  'local',
  'internal',
  'sandbox',
]);

/** @param {string | undefined} raw @returns {string | null} */
function apiUrlProblem(raw, webSameOrigin = false) {
  if (!raw) return 'nije podešen';
  // Web export behind the same nginx: the only relative address allowed (nginx rewrites it to /api/v1).
  if (webSameOrigin && raw.replace(/\/+$/, '') === '/api/backend') return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 'nije ispravan URL';
  }
  if (u.protocol !== 'https:') return 'mora biti https';
  if (u.username || u.password || u.search || u.hash) return 'sadrži zabranjene delove';
  // Jedna završna tačka (FQDN zapis) se normalizuje; ostalo ide kroz proveru labela. URL već spušta velika slova i pretvara IDN u punycode.
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (
    host === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.startsWith('[') ||
    /\.(local|test|localhost|internal)$/.test(host) ||
    /(^|\.)(ngrok[\w-]*|loca\.lt|trycloudflare)\.\w+$/.test(host) ||
    labels.some((l) => l.split('-').some((t) => DEV_TOKENS.has(t)))
  ) {
    return 'pokazuje na lokalni, razvojni ili test host';
  }
  // Provera po granici labela: samo ald1n.com ili njegov poddomen; svaki label ASCII (bez xn-- i bez praznih).
  const inZone = labels.length >= 2 && labels.slice(-2).join('.') === 'ald1n.com';
  if (
    !inZone ||
    !labels.every((l) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l) && !l.startsWith('xn--'))
  ) {
    return 'mora biti ald1n.com ili njegov poddomen';
  }
  if (u.pathname.replace(/\/+$/, '') !== '/api/v1') return 'putanja mora biti /api/v1';
  return null;
}

/**
 * Baca grešku (na srpskom, bez vrednosti iz okruženja) ako produkcijski build
 * ima neispravnu konfiguraciju. Van produkcije ne radi ništa.
 */
/** @param {Env} env @param {string | undefined} [apiUrl] @returns {void} */
function assertProductionConfig(env, apiUrl = env.EXPO_PUBLIC_API_URL) {
  if (!isProductionBuild(env)) return;
  /** @type {string[]} */
  const problems = [];
  // EXPO_PUBLIC_WEB_BUILD=1 postavlja samo Dockerfile.owner-mobile-web; nativni EAS profili ga nemaju.
  const web = env.EXPO_PUBLIC_WEB_BUILD === '1';
  const api = apiUrlProblem(apiUrl, web);
  if (api) problems.push(`EXPO_PUBLIC_API_URL ${api}`);
  const pid = env.EXPO_PUBLIC_EAS_PROJECT_ID?.trim();
  // Web nema push, pa ni EAS project id.
  if (!web && (!pid || !UUID.test(pid) || NIL_UUID.test(pid))) {
    problems.push('EXPO_PUBLIC_EAS_PROJECT_ID nedostaje ili nije ispravan');
  }
  if (problems.length) {
    throw new Error(`Neispravna produkcijska konfiguracija: ${problems.join('; ')}.`);
  }
}

module.exports = { isProductionBuild, assertProductionConfig };
