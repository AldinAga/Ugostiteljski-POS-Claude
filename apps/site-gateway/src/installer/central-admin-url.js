/**
 * The one implementation of "is this a usable Centralni Admin address". It is used by
 * installer/build.mjs (the build refuses a bad address), by configure.ts (the address from the
 * wizard) and, compiled and run with the bundled node.exe, by Setup itself (check-central-admin-url.ts),
 * so the three can never disagree. gateway.iss keeps no rules of its own.
 *
 * Plain JavaScript on purpose: build.mjs imports this file directly, and the release build must run
 * on Node 20 (no type stripping). tsc compiles it (allowJs) into dist/installer/ next to configure.js,
 * which is what Setup unpacks. Import nothing but node:* here.
 *
 * Trust in the licence parent lies in the pinned root key set, not in the domain. A production
 * Setup therefore accepts any PUBLIC https host, and only warns (`foreign`) when it is not
 * admin.ald1n.com. Staging builds keep their looser rules (http, LAN hosts).
 */
import { isIP } from 'node:net';

/** @typedef {'production' | 'staging'} BuildEnv */
/** @typedef {{ ok: true, url: string, foreign: boolean } | { ok: false, problem: string }} CentralAdminCheck */

// Names that only resolve inside a network: never a parent a production till can reach.
const NON_PUBLIC_SUFFIXES = new Set([
  'local',
  'localhost',
  'localdomain',
  'lan',
  'home',
  'internal',
  'intranet',
  'corp',
  'test',
  'invalid',
  'example',
  'arpa',
]);

// Second-level public suffixes below a two-letter country code (co.rs, co.uk, com.au, org.uk ...): a
// name under one of them is registered one label deeper.
const SECOND_LEVEL_SUFFIX = new Set(['co', 'com', 'org', 'net', 'in', 'edu', 'ac', 'gov', 'ltd']);

// The one host a production Setup accepts without the "foreign" confirmation.
const DEFAULT_CENTRAL_ADMIN_HOST = 'admin.ald1n.com';

// Test-environment words, matched as whole hyphen-separated parts of a subdomain label
// (admin-qa, uat-admin), so "stage" does not catch "backstage".
const TEST_ENVIRONMENT_PART = /(^|-)(stg|dev|test|staging|qa|uat|stage|sandbox|demo|preprod)(-|$)/;

/**
 * "production" or "staging", nothing else: a mistyped value must not switch the gate off.
 * @param {unknown} value
 * @returns {BuildEnv}
 */
export function parseBuildEnv(value) {
  if (value === 'production' || value === 'staging') return value;
  throw new Error(`BUILD_ENV must be "production" or "staging": ${String(value)}`);
}

/**
 * Splits installer-defaults.json into the build environment and the keys written to `.env`.
 * BUILD_ENV is required: a Setup without it is refused instead of being treated as staging.
 * @param {string} text
 * @returns {{ buildEnv: BuildEnv, env: Record<string, string | undefined> }}
 */
export function parseInstallerDefaults(text) {
  const raw = JSON.parse(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('installer-defaults.json is not an object');
  }
  const { BUILD_ENV, ...env } = raw;
  return { buildEnv: parseBuildEnv(BUILD_ENV), env };
}

/**
 * Validates and normalizes an address: scheme and host lower case, no trailing dot (Node's TLS
 * does not match a host with one), no default port, no trailing slash. The `problem` text is
 * Serbian and reads after "Adresa Centralnog Admina".
 * @param {string} value
 * @param {BuildEnv} buildEnv
 * @returns {CentralAdminCheck}
 */
export function checkCentralAdminUrl(value, buildEnv) {
  const production = buildEnv === 'production';
  const raw = value.trim();
  // `new URL` drops an empty "#" or "?", so the characters themselves are refused.
  if (/[?#]/.test(raw)) return refuse('mora biti adresa bez putanje');
  let url;
  try {
    url = new URL(raw);
  } catch {
    return refuse('nije ispravna adresa');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !production)) {
    return refuse(
      production ? 'mora počinjati sa https://' : 'mora počinjati sa http:// ili https://'
    );
  }
  if (url.username || url.password) return refuse('ne sme sadržati korisničko ime ni lozinku');
  if (url.pathname !== '/') return refuse('mora biti adresa bez putanje');

  // WHATWG lets %22, %27, %24 and the like through as host characters (new URL('https://a%22b.x')
  // has the host a"b.x), and a quote or $ in a host would then reach .env and the check's argv.
  // So the host is checked twice: as typed (letters and digits of any script, dots, hyphens; an IDN
  // is fine) and after normalization (punycode: ASCII letters, digits, dots, hyphens only).
  const typedAuthority = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0];
  if (!typedAuthority.startsWith('[')) {
    const typedHost = typedAuthority.replace(/:\d*$/, '');
    if (!/^[\p{L}\p{N}.-]+$/u.test(typedHost)) return refuse('nije ispravno ime domena');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const hostIsClean = host.startsWith('[')
    ? /^\[[0-9a-f:.]+\]$/.test(host)
    : /^[a-z0-9.-]+$/.test(host);
  if (!hostIsClean) return refuse('nije ispravno ime domena');
  let foreign = false;
  if (production) {
    const labels = host.split('.');
    const last = labels[labels.length - 1];
    if (host.startsWith('[') || isIP(host) !== 0) return refuse('ne sme biti IP adresa');
    if (labels.includes('')) return refuse('nije ispravno ime domena');
    if (labels.length < 2 || NON_PUBLIC_SUFFIXES.has(last)) {
      return refuse('nije javna adresa (localhost, .local i slična imena ne dolaze u obzir)');
    }
    if (/^\d+$/.test(last)) return refuse('nije ispravno ime domena');
    if (labels.some((label) => label === 'stg' || label === 'staging')) {
      return refuse('je adresa probnog (staging) okruženja');
    }
    // Subdomain labels like admin-stg or stg-admin (everything left of the registered domain)
    // are a test environment too; the registered domain itself (test-kafe.rs) stays valid. Under
    // co.rs, co.uk, com.au and the like the registered domain has three labels (demo.co.uk).
    // Taking two labels wrongly refuses demo.co.uk, never wrongly accepts: slice(0, -2) covers
    // every label slice(0, -3) does.
    // shortcut: common second-level suffixes under a two-letter code, not the full public suffix
    // list (jp's "ne.jp", "or.jp" still count two labels and a test word in them is refused).
    const registeredLabels =
      last.length === 2 && SECOND_LEVEL_SUFFIX.has(labels[labels.length - 2]) ? 3 : 2;
    if (labels.slice(0, -registeredLabels).some((label) => TEST_ENVIRONMENT_PART.test(label))) {
      return refuse('je adresa probnog (staging) okruženja');
    }
    // Only the registered default host is free of the warning: another ald1n.com subdomain
    // (pos.ald1n.com is the restaurants' admin-web) is the wrong address for this field. A port
    // other than the https default takes the same explicit opt-in.
    foreign = host !== DEFAULT_CENTRAL_ADMIN_HOST || url.port !== '';
  } else if (host === '' || host.split('.').includes('')) {
    return refuse('nije ispravno ime domena');
  }
  return {
    ok: true,
    url: `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`,
    foreign,
  };
}

// The key of a dotenv assignment (spaces around "=" and a leading "export" are allowed). Shared by
// configure.ts (mergeEnv) and existingCentralAdminUrl, so Setup and configure read .env alike.
export const ENV_ASSIGNMENT = /^\s*(?:export\s+)?([\w.-]+)\s*=/;

/**
 * CENTRAL_ADMIN_URL of an installed gateway's .env text ('' when there is none or it is empty).
 * The LAST non-empty occurrence counts: util.parseEnv, which the gateway loads .env with
 * (src/config/index.ts), lets a later duplicate win, and mergeEnv keeps every non-empty line while
 * dropping an empty `KEY=` duplicate, so the last non-empty value is the one that stays in effect.
 * A value may be single- or double-quoted; an unquoted one ends at " #".
 * @param {string} envText
 * @returns {string}
 */
export function existingCentralAdminUrl(envText) {
  let found = '';
  for (const line of envText.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const assignment = ENV_ASSIGNMENT.exec(line);
    if (assignment?.[1] !== 'CENTRAL_ADMIN_URL') continue;
    const rest = line.slice(assignment[0].length).trim();
    const quoted = /^(['"])(.*?)\1/.exec(rest);
    const value = quoted ? quoted[2].trim() : rest.replace(/\s+#.*$/, '').trim();
    if (value) found = value;
  }
  return found;
}

/** @param {string} problem @returns {CentralAdminCheck} */
function refuse(problem) {
  return { ok: false, problem };
}
