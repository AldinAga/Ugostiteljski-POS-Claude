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
 * ald1n.com. Staging builds keep their looser rules (http, LAN hosts).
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

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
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
    foreign = host !== 'ald1n.com' && !host.endsWith('.ald1n.com');
  } else if (host === '' || host.split('.').includes('')) {
    return refuse('nije ispravno ime domena');
  }
  return {
    ok: true,
    url: `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`,
    foreign,
  };
}

/** @param {string} problem @returns {CentralAdminCheck} */
function refuse(problem) {
  return { ok: false, problem };
}
