/**
 * The one implementation of "is this a usable Centralni Admin address". It is used by
 * installer/build.mjs (the build refuses a bad address), by configure.ts (the address from the
 * wizard) and, compiled and run with the bundled node.exe, by Setup itself (check-central-admin-url.ts),
 * so the three can never disagree. gateway.iss keeps no rules of its own.
 *
 * Keep this file free of imports other than node:* and free of TypeScript-only runtime syntax
 * (enums, parameter properties): build.mjs imports it as source, through Node's type stripping.
 *
 * Trust in the licence parent lies in the pinned root key set, not in the domain. A production
 * Setup therefore accepts any PUBLIC https host, and only warns (`foreign`) when it is not
 * ald1n.com. Staging builds keep their looser rules (http, LAN hosts).
 */
import { isIP } from 'node:net';

export type BuildEnv = 'production' | 'staging';

export type CentralAdminCheck =
  { ok: true; url: string; foreign: boolean } | { ok: false; problem: string };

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

/** "production" or "staging", nothing else: a mistyped value must not switch the gate off. */
export function parseBuildEnv(value: unknown): BuildEnv {
  if (value === 'production' || value === 'staging') return value;
  throw new Error(`BUILD_ENV must be "production" or "staging": ${String(value)}`);
}

/**
 * Splits installer-defaults.json into the build environment and the keys written to `.env`.
 * BUILD_ENV is required: a Setup without it is refused instead of being treated as staging.
 */
export function parseInstallerDefaults(text: string): {
  buildEnv: BuildEnv;
  env: Record<string, string | undefined>;
} {
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('installer-defaults.json is not an object');
  }
  const { BUILD_ENV, ...env } = raw as Record<string, string | undefined>;
  return { buildEnv: parseBuildEnv(BUILD_ENV), env };
}

/**
 * Validates and normalizes an address: scheme and host lower case, no trailing dot (Node's TLS
 * does not match a host with one), no default port, no trailing slash. The `problem` text is
 * Serbian and reads after "Adresa Centralnog Admina".
 */
export function checkCentralAdminUrl(value: string, buildEnv: BuildEnv): CentralAdminCheck {
  const production = buildEnv === 'production';
  const raw = value.trim();
  // `new URL` drops an empty "#" or "?", so the characters themselves are refused.
  if (/[?#]/.test(raw)) return refuse('mora biti adresa bez putanje');
  let url: URL;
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
    if (host.startsWith('[') || isIP(host) !== 0) return refuse('ne sme biti IP adresa');
    if (labels.includes('')) return refuse('nije ispravno ime domena');
    if (labels.length < 2 || NON_PUBLIC_SUFFIXES.has(labels[labels.length - 1]!)) {
      return refuse('nije javna adresa (localhost, .local i slična imena ne dolaze u obzir)');
    }
    if (/^\d+$/.test(labels[labels.length - 1]!)) return refuse('nije ispravno ime domena');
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

function refuse(problem: string): CentralAdminCheck {
  return { ok: false, problem };
}
