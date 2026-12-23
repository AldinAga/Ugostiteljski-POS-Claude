// CJS/JS namerno: Expo ucitava app.config.ts bez transpajlovanja uvezenih .ts fajlova.
/** @typedef {Record<string, string | undefined>} Env */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;

/** Produkcijski build: EAS profil ili EXPO_PUBLIC_APP_ENV (eas.json production ga postavlja). */
/** @param {Env} env @returns {boolean} */
function isProductionBuild(env) {
  return env.EXPO_PUBLIC_APP_ENV === 'production' || env.EAS_BUILD_PROFILE === 'production';
}

/** @param {string | undefined} raw @returns {string | null} */
function apiUrlProblem(raw) {
  if (!raw) return 'nije podešen';
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 'nije ispravan URL';
  }
  if (u.protocol !== 'https:') return 'mora biti https';
  if (u.username || u.password || u.search || u.hash) return 'sadrži zabranjene delove';
  const host = u.hostname.toLowerCase();
  const labels = host.split('.');
  if (
    host === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.startsWith('[') ||
    /\.(local|test|localhost|internal)$/.test(host) ||
    /(^|\.)(ngrok[\w-]*|loca\.lt|trycloudflare)\.\w+$/.test(host) ||
    labels.some((l) => /^(dev|staging|stage|test|demo)$/.test(l))
  ) {
    return 'pokazuje na lokalni, razvojni ili test host';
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
  const api = apiUrlProblem(apiUrl);
  if (api) problems.push(`EXPO_PUBLIC_API_URL ${api}`);
  const pid = env.EXPO_PUBLIC_EAS_PROJECT_ID?.trim();
  if (!pid || !UUID.test(pid) || NIL_UUID.test(pid)) {
    problems.push('EXPO_PUBLIC_EAS_PROJECT_ID nedostaje ili nije ispravan');
  }
  if (problems.length) {
    throw new Error(`Neispravna produkcijska konfiguracija: ${problems.join('; ')}.`);
  }
}

module.exports = { isProductionBuild, assertProductionConfig };
