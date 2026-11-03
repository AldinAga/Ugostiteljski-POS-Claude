/**
 * Gateway <-> cloud link, made from a pairing code instead of hand-edited env vars.
 *
 * WHY THIS EXISTS
 * ---------------
 * Connecting a new restaurant used to mean: call POST /devices/pairing-codes and
 * /pairing-codes/redeem by hand, then copy DEVICE_ID, DEVICE_CREDENTIAL, TENANT_ID,
 * LOCATION_ID and a licence public key into the gateway's environment. Nobody setting up a
 * restaurant can be expected to do that. Now admin-web mints the code, the operator types it
 * into the gateway's own /admin page, and the gateway redeems it itself and keeps the result
 * in `${DATA_DIR}/cloud-link.json`.
 *
 * The gateway is also an on-prem installation of Centralni admin (phase 2): for a site_gateway
 * the redeem answer carries an installation activation code cloud-api obtained from the parent,
 * and linking activates the licence with it (licensing/licence-manager.ts). The device pairing
 * is stored first and never depends on the licence step: a failed activation leaves a linked,
 * hard-locked gateway that retries, not an unlinked one whose credential was thrown away. The
 * activation code is a secret and is never written into this file.
 *
 * When the file exists, its identity (device, credential, tenant, location) is applied as a
 * whole, replacing a hand-set one in the environment: a DEVICE_ID from one pairing with a
 * credential or location from another would authenticate as nobody, and the file is the later,
 * deliberate choice. CLOUD_API_URL and EMPLOYEE_ASSERTION_PUBLIC_KEY only fill empty values.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { DPAPI_PREFIX, protectSecret, unprotectSecret } from '../core/dpapi.js';
import { deleteLocalConfig, getLocalConfig, setLocalConfig } from '../core/local-config.js';
import { hasUnsyncedEvents } from '../components/outbox-status.js';
import {
  ANNOUNCE_ID_KEY,
  ANNOUNCE_SECRET_KEY,
  CLAIM_KEYS,
  fingerprintOf,
} from '../components/announce-worker.js';

export const CLOUD_LINK_FILENAME = 'cloud-link.json';

export interface CloudLink {
  cloudApiUrl: string;
  deviceId: string;
  deviceCredential: string;
  tenantId: string;
  locationId: string | null;
  /** Verifies employee assertions (voids). Null if not fetched. */
  employeeAssertionPublicKey?: string | null;
  deviceName: string;
  /** The location's name as admin-web showed it, for the operator page only. Never trusted. */
  locationName?: string | null;
  /** The restaurant's name as the cloud answered the redeem, for the setup page only. */
  restaurantName?: string | null;
  linkedAt: string;
}

type Env = Record<string, string | undefined>;

function isUnset(value: string | undefined): boolean {
  // docker-compose's `${VAR:-}` passes an empty string, not an absent variable.
  return value === undefined || value.trim() === '';
}

export function cloudLinkPath(dataDir: string): string {
  return path.join(dataDir, CLOUD_LINK_FILENAME);
}

export type LinkState = 'unlinked' | 'linked' | 'revoked' | 'relink';
const LINK_STATE_KEY = 'link_state';
/**
 * Set at startup when the stored credential could not be opened. Kept apart from LINK_STATE_KEY
 * on purpose: a revocation is the cloud's verdict and permanent, while this is decided again at
 * every start (a PowerShell that timed out once must not become a revocation).
 */
const CREDENTIAL_UNREADABLE_KEY = 'link_credential_unreadable';

/**
 * unlinked: no link file. linked: a link file the cloud still honours. revoked: a link file
 * whose device the cloud revoked (the heartbeat saw DEVICE_REVOKED); the file stays, because it
 * names the restaurant whose unsent receipts this gateway still holds. relink: a link file whose
 * credential this machine could not open at startup (copied from another machine, damaged); the
 * gateway has no working identity, so it is linked again exactly like a revoked one.
 *
 * Never decrypts: the per-request routes call this, and the answer was settled at startup.
 */
export function getLinkState(dataDir: string, db: Database.Database): LinkState {
  if (!fs.existsSync(cloudLinkPath(dataDir))) return 'unlinked';
  if (getLocalConfig(db, LINK_STATE_KEY) === 'revoked') return 'revoked';
  return getLocalConfig(db, CREDENTIAL_UNREADABLE_KEY) === '1' ? 'relink' : 'linked';
}

export function setLinkState(db: Database.Database, state: 'linked' | 'revoked'): void {
  if (state === 'revoked') {
    setLocalConfig(db, LINK_STATE_KEY, 'revoked');
    return;
  }
  deleteLocalConfig(db, LINK_STATE_KEY);
  // A fresh link holds a credential this machine just protected itself.
  deleteLocalConfig(db, CREDENTIAL_UNREADABLE_KEY);
}

/**
 * Records, once per start, whether applyCloudLink could open the stored credential (main.ts
 * passes ApplyCloudLinkResult.credentialUnreadable). Set and cleared every start, so it always
 * describes this run.
 */
export function recordCredentialCheck(db: Database.Database, unreadable: boolean): void {
  if (unreadable) setLocalConfig(db, CREDENTIAL_UNREADABLE_KEY, '1');
  else deleteLocalConfig(db, CREDENTIAL_UNREADABLE_KEY);
}

/** States in which the stored link is no working identity and a new code may replace it. */
export function isReplaceable(state: LinkState): state is 'revoked' | 'relink' {
  return state === 'revoked' || state === 'relink';
}

/** The link file exists and the cloud has not revoked it. A revoked gateway is not linked. */
export function isLinked(dataDir: string, db: Database.Database): boolean {
  return getLinkState(dataDir, db) === 'linked';
}

/**
 * What the inbound auth hook asks before letting POST /api/cloud-link through without the
 * service token: is there anything here a stranger on the LAN must not replace? Besides a live
 * link, that is an identity configured by hand in the environment (no link file): linking it
 * away is an operator decision, so it keeps the token.
 */
export function isLinkedOrHandConfigured(
  dataDir: string,
  db: Database.Database,
  config: { DEVICE_ID?: string; DEVICE_CREDENTIAL?: string }
): boolean {
  if (isLinked(dataDir, db)) return true;
  const hasFile = fs.existsSync(cloudLinkPath(dataDir));
  return !hasFile && Boolean(config.DEVICE_ID && config.DEVICE_CREDENTIAL);
}

/** The stored link without its credential: what names, status and tenant checks need. */
export type CloudLinkMeta = Omit<CloudLink, 'deviceCredential'>;

function parseCloudLinkFile(dataDir: string): CloudLink | null {
  let raw: string;
  try {
    raw = fs.readFileSync(cloudLinkPath(dataDir), 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<CloudLink>;
  if (!parsed.deviceId || !parsed.deviceCredential || !parsed.tenantId || !parsed.cloudApiUrl) {
    throw new Error(`${CLOUD_LINK_FILENAME} is missing required fields`);
  }
  return parsed as CloudLink;
}

/**
 * Reads the link WITHOUT decrypting the credential. Public per-request routes (setup status, the
 * owner's page) only need names, and unprotecting spawns a synchronous PowerShell that would
 * stall the gateway's event loop on every reload; a DPAPI failure must not blank the names either.
 */
export function readCloudLinkMeta(dataDir: string): CloudLinkMeta | null {
  const parsed = parseCloudLinkFile(dataDir);
  if (!parsed) return null;
  const { deviceCredential: _protected, ...meta } = parsed;
  return meta;
}

/** Reads the link with the plain credential. Only for code that actually uses the credential. */
export function readCloudLink(dataDir: string): CloudLink | null {
  const parsed = parseCloudLinkFile(dataDir);
  if (!parsed) return null;
  // The file holds the DPAPI form on Windows; the caller gets the plain credential.
  return { ...parsed, deviceCredential: unprotectSecret(parsed.deviceCredential) };
}

export interface ApplyCloudLinkResult {
  /** The env keys this call filled in from the file. */
  applied: string[];
  /** Set when the file exists but was not used, with the reason, for a startup warning. */
  skipped?: string;
  /** The env DEVICE_ID the stored link replaced, for a startup log line. */
  replacedEnvIdentity?: string;
  /**
   * Set when the stored link has no restaurant name, for one startup log line. A gateway linked
   * before the redeem answer's names were kept shows a bare "Povezan" on its setup page. The cloud
   * has no route that gives a linked gateway those names later (the heartbeat answers none), so
   * they stay empty rather than guessed: linking again (a new gateway code) stores them.
   */
  namesNote?: string;
  /**
   * The file is intact but its credential cannot be opened on this machine (DPAPI). main.ts hands
   * this to recordCredentialCheck, so the gateway reports "relink" instead of a "Povezan" that
   * cannot authenticate, and takes a new code. A corrupt file does not set it: its tenant cannot
   * be read for the same-tenant guard.
   */
  credentialUnreadable?: true;
  /** The one-time protection of a credential an older version stored in clear: done, or why not. */
  protectNote?: string;
}

/**
 * An older version stored the credential in clear. Rewrite the file with it protected, once, at
 * startup. protectSecret decides the platform (it is the identity off Windows), so an unchanged
 * value means there is nothing to do. A failure only notes it: the file keeps working as it is.
 */
function protectLegacyCredential(dataDir: string, parsed: CloudLink): string | undefined {
  if (parsed.deviceCredential.startsWith(DPAPI_PREFIX)) return undefined;
  const target = cloudLinkPath(dataDir);
  const temp = `${target}.${process.pid}.${Date.now()}.protect.tmp`;
  try {
    const protectedValue = protectSecret(parsed.deviceCredential);
    if (protectedValue === parsed.deviceCredential) return undefined;
    fs.writeFileSync(
      temp,
      JSON.stringify({ ...parsed, deviceCredential: protectedValue }, null, 2),
      { mode: 0o600 }
    );
    // A rename over the old file: at every instant a complete link file is under the real name.
    fs.renameSync(temp, target);
    return `${CLOUD_LINK_FILENAME}: the credential stored in clear is now protected with DPAPI`;
  } catch (err: any) {
    fs.rmSync(temp, { force: true });
    return `${CLOUD_LINK_FILENAME}: could not protect the credential stored in clear (${err?.message ?? err}); it stays as it is`;
  }
}

/**
 * Fills empty env vars from the stored link. Call between two loadConfig() passes: the first
 * resolves DATA_DIR (which may itself come from .env), the second sees the applied values.
 */
export function applyCloudLink(dataDir: string, env: Env = process.env): ApplyCloudLinkResult {
  let parsed: CloudLink | null;
  try {
    parsed = parseCloudLinkFile(dataDir);
  } catch (err: any) {
    return {
      applied: [],
      skipped: `${cloudLinkPath(dataDir)} is unreadable (${err?.message ?? err}); the gateway runs unlinked`,
    };
  }
  if (!parsed) return { applied: [] };

  const protectNote = protectLegacyCredential(dataDir, parsed);
  let link: CloudLink;
  try {
    // The value read above, not the rewritten file: a plain one passes through unchanged.
    link = { ...parsed, deviceCredential: unprotectSecret(parsed.deviceCredential) };
  } catch (err: any) {
    // Decided here, once per start; the per-request routes never decrypt (readCloudLinkMeta).
    return {
      applied: [],
      skipped: `${cloudLinkPath(dataDir)}: the credential cannot be opened (${err?.message ?? err}); the gateway runs unlinked and takes a new code`,
      credentialUnreadable: true,
      ...(protectNote ? { protectNote } : {}),
    };
  }

  // The file exists only because an operator linked this gateway through its /admin page, which
  // is offered on top of a hand-set identity on purpose ("Poveži preko čarobnjaka"). That later,
  // deliberate act wins over whatever was typed into the environment earlier.
  const replacedEnvIdentity =
    !isUnset(env.DEVICE_ID) && env.DEVICE_ID !== link.deviceId ? env.DEVICE_ID : undefined;

  // The identity is one unit: the cloud registered this device for exactly this tenant and
  // location, so a TENANT_ID/LOCATION_ID left in the environment (docker-compose also feeds them
  // to the POS and KDS builds) must not pair the stored credential with another location.
  const identity: Record<string, string> = {
    DEVICE_ID: link.deviceId,
    DEVICE_CREDENTIAL: link.deviceCredential,
    // The gateway's site identity is the cloud device it was registered as.
    SITE_ID: link.deviceId,
    TENANT_ID: link.tenantId,
    LOCATION_ID: link.locationId ?? '',
  };
  // Where to reach the cloud and how to verify it stay the operator's call when set.
  const fallbacks: Record<string, string | null> = {
    CLOUD_API_URL: link.cloudApiUrl,
    EMPLOYEE_ASSERTION_PUBLIC_KEY: link.employeeAssertionPublicKey ?? null,
  };

  const applied: string[] = [];
  for (const [key, value] of Object.entries(identity)) {
    env[key] = value;
    applied.push(key);
  }
  for (const [key, value] of Object.entries(fallbacks)) {
    if (value && isUnset(env[key])) {
      env[key] = value;
      applied.push(key);
    }
  }
  const namesNote = link.restaurantName
    ? undefined
    : `${CLOUD_LINK_FILENAME} has no restaurant name (linked before names were stored): the setup page shows "Povezan" without it until the gateway is linked again; the cloud offers no route to fetch it`;
  return {
    applied,
    replacedEnvIdentity,
    ...(namesNote ? { namesNote } : {}),
    ...(protectNote ? { protectNote } : {}),
  };
}

/** A failure the operator can act on; `message` is shown on the gateway page as is. */
export class CloudLinkError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** A stable machine code for the page; absent = the generic CLOUD_LINK_FAILED. */
    readonly code?: string,
    /**
     * For GATEWAY_MISMATCH, the cloud's kind: NOT_PICKED (the wizard has not picked a gateway
     * yet, so the setup page waits and retries) or OTHER_GATEWAY (a verdict).
     */
    readonly kind?: string
  ) {
    super(message);
    this.name = 'CloudLinkError';
  }
}

/** Accepts `https://host`, `https://host/` and `https://host/api/v1`; returns the bare origin+path. */
export function normalizeCloudApiUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new CloudLinkError('Adresa oblaka nije ispravna (primer: https://pos.example.rs).', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CloudLinkError('Adresa oblaka mora počinjati sa http:// ili https://.', 400);
  }
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${url.origin}${pathname}`;
}

/** cloud-api's English BadRequest messages for a code, in the words the operator needs. */
function describeRedeemFailure(
  status: number,
  message: string,
  code: string | undefined,
  fingerprint: string | null,
  kind?: string
): string {
  if (code === 'TENANT_MISMATCH') {
    return 'Na ovom gateway-u ima neposlatih računa — povežite ga ponovo sa istim lokalom.';
  }
  if (code === 'GATEWAY_MISMATCH' && kind === 'NOT_PICKED') {
    // The owner has not picked a gateway in the wizard yet; the setup page waits for it.
    const which = fingerprint ? ' (oznaka ' + fingerprint + ')' : '';
    return (
      'Gateway za ovaj kod još nije izabran u Upravljanju lokalom. Izaberite ovaj gateway' +
      which +
      ' u čarobnjaku.'
    );
  }
  if (code === 'GATEWAY_MISMATCH') {
    // The code was picked in the wizard for a different gateway on this network, or for none.
    const which = fingerprint ? ` (oznaka ${fingerprint})` : '';
    return (
      'Ovaj kod je izabran za drugi gateway. U Upravljanju lokalom izaberite ovaj gateway' +
      `${which} ili napravite novi kod.`
    );
  }
  if (/already been used/i.test(message)) {
    return 'Ovaj kod je već iskorišćen. U Upravljanju lokalom napravite novi.';
  }
  if (/expired/i.test(message)) return 'Kod je istekao. U Upravljanju lokalom napravite novi.';
  if (/invalid pairing code/i.test(message)) {
    return 'Kod nije ispravan. Proverite da li ste ga dobro prepisali.';
  }
  if (status === 429) return 'Previše pokušaja. Sačekajte minut pa pokušajte ponovo.';
  return `Oblak je odbio kod (${status}${message ? `: ${message}` : ''}).`;
}

async function readJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export interface LinkToCloudInput {
  dataDir: string;
  cloudApiUrl: string;
  code: string;
  name: string;
  locationName?: string;
  appVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** This gateway's database: its announcement is dropped once the link is made. */
  db?: Database.Database;
  /**
   * The announcement this gateway made, presented so the cloud can tell that the code was
   * picked for THIS gateway in the wizard (it answers GATEWAY_MISMATCH otherwise).
   */
  announce?: { id: string; secret: string };
  /**
   * Activates the Centralni admin licence with the code the redeem returned
   * (LicenceManager.activate). Absent = this gateway cannot activate (no licence manager).
   */
  activateLicence?: (
    activationCode: string
  ) => Promise<{ ok: true } | { ok: false; retryable?: boolean; message: string }>;
}

export interface LinkToCloudResult {
  link: CloudLink;
  /** Things that work but need attention, in Serbian, for the operator page. */
  warnings: string[];
  /** Whether the licence was activated as part of this link. False = hard-locked until it is. */
  licenceActivated: boolean;
}

let linkInFlight = false;

/**
 * One redemption at a time across every path on this box (the code typed on the setup page and
 * the ClaimWatcher): two at once could each burn a pairing code at the cloud. Returns a release
 * function, or null when another link is already running.
 */
export function tryBeginLink(): (() => void) | null {
  if (linkInFlight) return null;
  linkInFlight = true;
  return () => {
    linkInFlight = false;
  };
}

/**
 * Redeems a cloud pairing code as this gateway and stores the resulting identity.
 *
 * The file is created with link(2) from a temp file, which fails if it already exists: two
 * concurrent attempts cannot both store an identity, and a crash mid-write never leaves a
 * half-written credential file under the real name.
 *
 * A REVOKED gateway (the cloud revoked its device, see HeartbeatWorker) may link again. Its old
 * link file is kept as cloud-link.revoked-<time>.json, but only after the cloud has accepted the
 * new code, and while receipts are still unsent the cloud is told which restaurant they belong to
 * (expectedTenantId): a code for another restaurant is refused there, so unsynced payments are
 * never moved to a different tenant. Linking never touches the outbox.
 */
export async function linkToCloud(input: LinkToCloudInput): Promise<LinkToCloudResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 15000;
  const cloudApiUrl = normalizeCloudApiUrl(input.cloudApiUrl);
  const apiBase = `${cloudApiUrl}/api/v1`;
  const code = input.code.replace(/[\s-]/g, '').toUpperCase();
  if (!code) throw new CloudLinkError('Unesite kod iz Upravljanja lokalom.', 400);

  const target = cloudLinkPath(input.dataDir);
  const state: LinkState = input.db
    ? getLinkState(input.dataDir, input.db)
    : fs.existsSync(target)
      ? 'linked'
      : 'unlinked';
  if (state === 'linked') {
    throw new CloudLinkError('Gateway je već povezan sa oblakom.', 409);
  }
  // A revoked link and one whose credential cannot be opened are replaced the same way, and the
  // tenant for the guard below is read without decrypting anything.
  const previous = isReplaceable(state) ? readCloudLinkMeta(input.dataDir) : null;

  // The redeem spends the code at the cloud and hands the credential over once. If this machine
  // cannot protect it afterwards, the code would be gone with nothing stored, so DPAPI is tried on
  // a throwaway value first (protectSecret is the identity off Windows).
  try {
    protectSecret('dpapi-probe');
  } catch (err: any) {
    throw new CloudLinkError(
      'Gateway ne može da zaštiti kredencijal na ovom računaru (DPAPI), pa povezivanje nije ' +
        `pokušano. Kod nije iskorišćen. ${err?.message ?? ''}`.trim(),
      500
    );
  }
  // Only asked for when there is something to protect: receipts the cloud does not have yet.
  const expectedTenantId =
    previous && input.db && hasUnsyncedEvents(input.db) ? previous.tenantId : undefined;

  let res: Response;
  try {
    res = await fetchImpl(`${apiBase}/devices/pairing-codes/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        name: input.name,
        platform: os.platform(),
        appVersion: input.appVersion,
        ...(input.announce
          ? { announceId: input.announce.id, announceSecret: input.announce.secret }
          : {}),
        ...(expectedTenantId ? { expectedTenantId } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CloudLinkError(
      `Oblak nije dostupan na ${cloudApiUrl}. Proverite adresu i internet vezu.`,
      502
    );
  }

  const body = await readJson(res);
  if (!res.ok) {
    const message = Array.isArray(body?.message)
      ? body.message.join(', ')
      : String(body?.message ?? '');
    const code: string | undefined = typeof body?.code === 'string' ? body.code : undefined;
    const kind: string | undefined =
      code === 'GATEWAY_MISMATCH' && (body?.kind === 'NOT_PICKED' || body?.kind === 'OTHER_GATEWAY')
        ? body.kind
        : undefined;
    throw new CloudLinkError(
      describeRedeemFailure(
        res.status,
        message,
        code,
        input.announce ? fingerprintOf(input.announce.secret) : null,
        kind
      ),
      res.status === 429 ? 429 : 400,
      code === 'GATEWAY_MISMATCH' || code === 'TENANT_MISMATCH' ? code : undefined,
      kind
    );
  }

  const deviceId: unknown = body?.deviceId;
  const credential: unknown = body?.credential;
  const device = body?.device ?? {};
  if (typeof deviceId !== 'string' || typeof credential !== 'string' || !device.tenantId) {
    throw new CloudLinkError('Oblak je vratio neočekivan odgovor na kod.', 502);
  }
  if (device.deviceType !== 'site_gateway') {
    // The cloud already registered a device for this code; it just is not a gateway. Saying so
    // lets the operator revoke it rather than wonder about a stray entry in the device list.
    throw new CloudLinkError(
      `Ovaj kod je napravljen za drugi tip uređaja (${device.deviceType}). ` +
        'U Upravljanju lokalom pokrenite „Povezivanje restorana” i iskoristite taj kod.',
      400
    );
  }

  const warnings: string[] = [];
  const employeeAssertionPublicKey = await fetchEmployeeAssertionKey(
    fetchImpl,
    apiBase,
    timeoutMs
  ).catch(() => null);
  if (!employeeAssertionPublicKey) {
    warnings.push(
      'Javni ključ za potvrde zaposlenih nije preuzet; storniranje na kasi neće raditi ' +
        'dok se EMPLOYEE_ASSERTION_PUBLIC_KEY ne podesi.'
    );
  }

  const link: CloudLink = {
    cloudApiUrl,
    deviceId,
    deviceCredential: credential,
    tenantId: device.tenantId,
    locationId: device.locationId ?? null,
    employeeAssertionPublicKey,
    deviceName: input.name,
    // The cloud's answer wins: a code-only link has no wizard-supplied name, and the wizard's is
    // display text from a URL.
    locationName:
      typeof body?.locationName === 'string' ? body.locationName : (input.locationName ?? null),
    restaurantName: typeof body?.restaurantName === 'string' ? body.restaurantName : null,
    linkedAt: new Date().toISOString(),
  };

  fs.mkdirSync(input.dataDir, { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  // Protect before the temp file exists: a failure leaves nothing on disk and no half link.
  const onDisk: CloudLink = { ...link, deviceCredential: protectSecret(link.deviceCredential) };
  fs.writeFileSync(temp, JSON.stringify(onDisk, null, 2), { mode: 0o600 });
  if (previous) {
    replaceRevokedLink(input.dataDir, target, temp);
  } else {
    try {
      fs.linkSync(temp, target);
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        throw new CloudLinkError('Gateway je već povezan sa oblakom.', 409);
      }
      throw err;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  if (input.db) setLinkState(input.db, 'linked');

  // The announcement has done its job; a revoked gateway announces afresh under a new id.
  if (input.db) {
    deleteLocalConfig(input.db, ANNOUNCE_ID_KEY);
    deleteLocalConfig(input.db, ANNOUNCE_SECRET_KEY);
    for (const key of CLAIM_KEYS) deleteLocalConfig(input.db, key);
  }

  // Only now, with the device identity safely stored, the licence: an activation failure must
  // never cost the pairing (the redeemed code is single-use, the credential is shown once).
  const licenceActivated = await activateLicence(input, body, warnings);
  return { link, warnings, licenceActivated };
}

/**
 * Swaps a revoked link file for the new one. The old file is copied to
 * cloud-link.revoked-<time>.json first and the new one is moved over it, so at every instant a
 * crash leaves a complete link file under the real name: the restaurant the unsent receipts
 * belong to is never forgotten. (The route admits one link attempt at a time.)
 */
function replaceRevokedLink(dataDir: string, target: string, temp: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = path.join(dataDir, `cloud-link.revoked-${stamp}.json`);
  fs.copyFileSync(target, archive);
  try {
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    fs.rmSync(archive, { force: true });
    throw err;
  }
}

async function activateLicence(
  input: LinkToCloudInput,
  redeemBody: any,
  warnings: string[]
): Promise<boolean> {
  const activationCode: unknown = redeemBody?.activationCode;
  if (typeof activationCode !== 'string' || activationCode === '') {
    const why =
      typeof redeemBody?.activationCodeError === 'string'
        ? redeemBody.activationCodeError
        : 'oblak nije vratio aktivacioni kod.';
    warnings.push(`Licenca nije aktivirana: ${why} Gateway ostaje zaključan dok se ne aktivira.`);
    return false;
  }
  if (!input.activateLicence) {
    warnings.push('Licenca nije aktivirana: gateway nema podešen Centralni admin.');
    return false;
  }
  try {
    const outcome = await input.activateLicence(activationCode);
    if (outcome.ok) return true;
    warnings.push(`Licenca nije aktivirana: ${outcome.message}`);
  } catch (err: any) {
    warnings.push(`Licenca nije aktivirana: ${err?.message ?? 'greška pri aktivaciji'}`);
  }
  return false;
}

/**
 * The key employee assertions (voids) are verified with. cloud-api signs them with a key of
 * their own, so this is NOT the licence key fetched above; with one it would verify nothing.
 */
async function fetchEmployeeAssertionKey(
  fetchImpl: typeof fetch,
  apiBase: string,
  timeoutMs: number
): Promise<string | null> {
  const res = await fetchImpl(`${apiBase}/devices/trust-keys`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const key = (await readJson(res))?.employeeAssertion?.publicKey;
  return typeof key === 'string' && key.length > 0 ? key : null;
}
