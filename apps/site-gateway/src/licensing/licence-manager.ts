import { createPrivateKey } from 'node:crypto';
import {
  EMPTY_MEMORY,
  MAX_CLOCK_SKEW_MS,
  acceptKeySet,
  createAccessResolver,
  evaluateLicense,
  fromBase64Url,
  generateSigningKeyPair,
  type AccessDecision,
  type KeySet,
  type LicenseEnvelope,
  type LicenseEvaluation,
  type LicensePayload,
  type SignedKeySet,
  type VerifierMemory,
} from '@platform/licensing';
import type { Logger } from '../core/logger.js';
import type { LicenceStore, InstallationSecret, RevocationVerdicts } from './licence-store.js';
import {
  ParentRefusal,
  ParentUnavailable,
  type InstallationAuth,
  type LicenceClient,
} from './licence-client.js';
import { inFlightWork } from '../core/in-flight.js';
import { decodePin } from '../installer/test-trust-root.js';

/**
 * The site gateway as an on-prem installation of Centralni admin (phase 2, spec §6 and §12).
 *
 * Lifecycle: at pairing cloud-api hands the gateway an activation code; `activate()` generates
 * the installation's Ed25519 key pair, registers the public half with the code and stores the
 * signed licence. From then on the gateway runs on that licence OFFLINE: `evaluate()` verifies
 * it locally with @platform/licensing against the pinned trusted key set, every time, and never
 * needs the network. The network only refreshes it: a heartbeat every 5 minutes (records the
 * server's time, the rollback guard's anchor) and GET /v1/license when the heartbeat reports a
 * newer revision or when a licence interval (10 minutes) has passed.
 *
 * What it never does: unlock because it does not know. No installation, no licence, an
 * unverifiable licence, a revoked installation -- all evaluate INVALID and hard-lock.
 */

export type LicenceStateName = 'VALID' | 'GRACE' | 'EXPIRED' | 'INVALID';

/** Task 10 interface: what the rest of the gateway reads. */
export interface LicenceState {
  state: LicenceStateName;
  reason?: string;
  modules: string[];
}

export interface LicenceSnapshot extends LicenceState {
  activated: boolean;
  revoked: boolean;
  installationId: string | null;
  revision: number | null;
  subscriptionStatus: LicensePayload['subscription_status'] | null;
  /**
   * The subscription status signed into the STORED licence, which the gateway verified when it
   * accepted it (applyEnvelope and activation store nothing that failed verification, and an older
   * revision never replaces a newer one). Unlike subscriptionStatus it survives an evaluation the
   * SDK refuses: a clock set back more than ~10 minutes gives INVALID/clock_rollback, which drops
   * the status. It is read only to keep a signed block (suspended, cancelled) locked under such a
   * refusal; it is not re-verified at read time and can be as old as the last refresh.
   */
  lastSignedSubscriptionStatus?: LicensePayload['subscription_status'] | null;
  expiryMode: LicensePayload['expiry_mode'] | null;
  validUntil: string | null;
  graceUntil: string | null;
  limits: Record<string, number | null>;
  activationPending: boolean;
  activationError: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
  lastContactAt: string | null;
  /** Did the last call to Centralni admin get an answer? Null before any call this process. */
  centralAdminReachable: boolean | null;
  /**
   * True while the last refused call was a signature refusal that the Center's own Date header
   * traces to this device's clock. A diagnosis only: it never changes the licence state or the lock.
   */
  clockWrong: boolean;
  /** Device clock minus the Center's, in seconds (positive = the device is ahead); null unless clockWrong. */
  clockSkewSeconds: number | null;
}

export type ActivationOutcome = { ok: true } | { ok: false; retryable: boolean; message: string };
export type ApplyOutcome = 'applied' | 'stale' | 'invalid';

export interface LicenceManagerOptions {
  store: LicenceStore;
  /** Null when CENTRAL_ADMIN_URL is not configured: the gateway can run a stored licence only. */
  client: LicenceClient | null;
  /** CENTRAL_ADMIN_ROOT_KEYSET, parsed. Null = nothing can be verified, so nothing is trusted. */
  rootKeySet: KeySet | null;
  /** Why CENTRAL_ADMIN_ROOT_KEYSET was refused, when it was set but invalid (not when unset). */
  rootKeySetError?: string | null;
  logger: Logger;
  /** Sent in the heartbeat. */
  version: string;
  /** The gateway's hard-lock allow-list: what an expired safe_mode licence still permits. */
  safeModeAllowed?: Iterable<string>;
  now?: () => Date;
  heartbeatIntervalMs?: number;
  licenceIntervalMs?: number;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/**
 * The licensing package's own timestamp rule (parseUtc, not exported): at most 3 decimals and a
 * real calendar date. acceptKeySet throws on a trusted set whose issued_at fails it, so the pin is
 * held to the same rule up front; ISO_UTC above (up to 9 decimals) let such a pin through and the
 * throw came after the activation code was spent. NaN when the package would refuse it.
 */
const PACKAGE_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function packageUtc(value: unknown): number {
  if (typeof value !== 'string' || !PACKAGE_UTC.test(value)) return NaN;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return NaN;
  return new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

/**
 * How often the licence (GET /v1/license) and the key set (GET /v1/keys) are fetched when nothing
 * announces a change. The heartbeat never announces a suspension (the Centralni admin re-signs only
 * on a GET), so this is how long a paid-up restaurant, or one that was suspended, can be out of date
 * on a till that stays unlocked. Was an hour; ten minutes is one conditional GET (a 304 when
 * unchanged) per gateway. The check runs on heartbeat ticks, so see intervalElapsed for the rhythm.
 */
export const DEFAULT_LICENCE_INTERVAL_MS = 10 * 60 * 1000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** See recordServerTime. */
const MAX_SERVER_TIME_LEAD_MS = 24 * 60 * 60 * 1000;

/** Activation refusals that do not burn the code: the same code can work later. */
const RETRYABLE_ACTIVATION_CODES = new Set(['subscription_not_live', 'too_many_requests']);

const MSG_NO_ROOT =
  'CENTRAL_ADMIN_ROOT_KEYSET nije podešen, pa gateway ne može da proveri licencu. ' +
  'Podesite ga (izlaz GET /v1/keys sa Centralnog admina) i pokrenite gateway ponovo; ' +
  'aktivacioni kod je sačuvan i biće iskorišćen tada.';
const MSG_NO_URL =
  'CENTRAL_ADMIN_URL nije podešen, pa gateway ne može da aktivira licencu. ' +
  'Podesite ga i pokrenite gateway ponovo; aktivacioni kod je sačuvan.';
const MSG_ROOT_TIME =
  'CENTRAL_ADMIN_ROOT_KEYSET ima vreme izdavanja koje licencni paket ne prihvata (najviše 3 decimale ' +
  'sekunde, npr. 2026-12-26T10:00:00.123Z). Ispravite ga i pokrenite gateway ponovo; ' +
  'aktivacioni kod nije potrošen.';
const MSG_UNAVAILABLE =
  'Centralni admin trenutno nije dostupan; gateway će sam ponovo pokušati aktivaciju.';
const MSG_UNAUTHENTICATED =
  'Centralni admin nije prihvatio potpis gateway-a. Proverite da li sat gateway-a tačno ' +
  'pokazuje vreme (dozvoljeno odstupanje je 5 minuta).';
const MSG_CLOCK_WRONG =
  'Sat uređaja nije tačan. Podesite tačno vreme na uređaju; Centralni admin odbija potpisane ' +
  'zahteve kada sat odstupa više od 5 minuta. Veza sa Centralnim adminom postoji; gateway nastavlja sam čim se sat podesi.';
/**
 * The clock is blamed only when the offset is beyond what the Center itself accepts (its window,
 * MAX_CLOCK_SKEW_MS = 5 minutes) PLUS a margin for the time between signing and reading the
 * response (the request timeout, 15 s). The Date header and our clock are read after the request,
 * not at signing, so inside the window a 401 means something else (nonce, key, signature) and
 * saying "clock" would be a false diagnosis; beyond window + margin the Center certainly refused
 * for the clock. A skew in between stays the generic refusal text, which already mentions the clock.
 */
const CLOCK_WRONG_MIN_SKEW_MS = MAX_CLOCK_SKEW_MS + 15_000;
const MSG_REVOKED = 'Instalacija je opozvana u Centralnom adminu.';
const MSG_REVOKED_UNCONFIRMED =
  'Centralni admin javlja da je instalacija opozvana. Gateway se zaključava tek ako se to ' +
  'ponovi u narednom satu; proverite da je CENTRAL_ADMIN_URL ispravan.';
/**
 * Unsigned "installation_revoked" answers needed in a row, and the time they must span. With the
 * gap bound below the count is implied (two answers can never span more than the span), so it is a
 * safety net that documents the "3 in a row" promise; the gap and span rules do the real work.
 */
export const REVOCATION_CONFIRM_COUNT = 3;
export const REVOCATION_CONFIRM_SPAN_MS = 60 * 60 * 1000;
/**
 * Longest pause between two verdicts that still count as one streak: 9 heartbeats (5 minutes
 * each). Without it a false answer, a long outage and two more false answers would add up to a lock.
 */
export const REVOCATION_MAX_GAP_MS = 45 * 60 * 1000;

/**
 * CENTRAL_ADMIN_ROOT_KEYSET: the key set an operator pins at install time. Accepts what
 * `GET {CENTRAL_ADMIN_URL}/v1/keys` prints (a signed key set) or a bare `{issued_at, keys}`,
 * as raw JSON or base64 of it (env files and quoting do not mix well). A signed set must verify
 * against its own keys, which catches a truncated or hand-edited paste before it locks a till.
 */
export function parseRootKeySet(
  raw: string | undefined | null,
  now: Date = new Date()
): KeySet | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null;
  const fail = (why: string): never => {
    throw new Error(`CENTRAL_ADMIN_ROOT_KEYSET nije ispravan skup ključeva (${why}).`);
  };
  let parsed: any;
  try {
    // The same decoding the production start-up check reads the pin with (config/index.ts).
    parsed = decodePin(raw);
  } catch {
    return fail('nije JSON');
  }
  // Same structural checks for both shapes. A signed payload runs them BEFORE the signature, so
  // a malformed set is reported as malformed and not as a bad signature.
  const checkShape = (keySet: KeySet): void => {
    if (Number.isNaN(packageUtc(keySet.issued_at))) {
      fail('issued_at: najviše 3 decimale sekunde');
    }
    if (Date.parse(keySet.issued_at) > now.getTime() + MAX_SERVER_TIME_LEAD_MS) {
      fail('issued_at je više od 24 h u budućnosti');
    }
    if (keySet.keys.length === 0) fail('prazan');
    const seen = new Set<string>();
    for (const k of keySet.keys) {
      if (typeof k?.key_id !== 'string' || typeof k?.public_key !== 'string') fail('ključ');
      if (seen.has(k.key_id)) fail(`duplikat key_id ${k.key_id}`);
      seen.add(k.key_id);
      let raw32: Uint8Array | null = null;
      try {
        raw32 = fromBase64Url(k.public_key);
      } catch {
        // not base64url
      }
      if (raw32 === null || raw32.length !== 32) {
        fail(`public_key od ${k.key_id} nije base64url od 32 bajta`);
      }
      const from = packageUtc(k.active_from);
      if (Number.isNaN(from)) fail(`active_from od ${k.key_id}`);
      if (k.active_until !== null) {
        const until = packageUtc(k.active_until);
        if (Number.isNaN(until) || from > until) fail(`active_from/active_until od ${k.key_id}`);
      }
    }
    if (!keySet.keys.some((k) => k.active_until === null)) fail('nema otvorenog ključa');
  };
  let keySet: KeySet;
  if (parsed?.payload?.type === 'keyset') {
    // A set copied after a rotation is signed by the previous key, which that very set already
    // retires (active_until set), so acceptKeySet's rule 4 would refuse it. The pin is its own
    // trust anchor: the check is that the named signer is one of ITS keys and the signature holds.
    // For the signer only active_from <= issued_at applies; its active_until is opened here and
    // ignored. The returned set keeps the real active_until values, so later sets are still
    // checked against the chain (a retired key cannot sign the next one).
    const own = Array.isArray(parsed.payload.keys) ? parsed.payload.keys : [];
    checkShape({ issued_at: String(parsed.payload.issued_at), keys: own });
    const self = acceptKeySet(parsed, {
      issued_at: '1970-01-01T00:00:00Z',
      keys: own.map((k: any) => ({ ...k, active_until: null })),
    });
    if (!self.ok) return fail(`potpis: ${self.reason}`);
    keySet = self.keySet;
  } else if (typeof parsed?.issued_at === 'string' && Array.isArray(parsed?.keys)) {
    keySet = { issued_at: parsed.issued_at, keys: parsed.keys };
  } else {
    return fail('nema issued_at i keys');
  }
  checkShape(keySet);
  return keySet;
}

/**
 * parseRootKeySet for startup: never throws. `error` is the operator-facing message (it names
 * CENTRAL_ADMIN_ROOT_KEYSET) that LicenceManager reports as root_keyset_invalid.
 */
export function loadRootKeySet(
  raw: string | undefined | null,
  now?: Date
): { keySet: KeySet | null; error: string | null } {
  try {
    return { keySet: parseRootKeySet(raw, now), error: null };
  } catch (err) {
    return { keySet: null, error: (err as Error).message };
  }
}

/** A server time in the SDK's timestamp form (SPEC 3), or null if it is not a real instant. */
function normalizeServerTime(value: string): string | null {
  if (!ISO_UTC.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function newInstallationKey(): Pick<InstallationSecret, 'publicKey' | 'privateKey'> {
  const pair = generateSigningKeyPair();
  // signRequest takes the raw 32-byte seed; the JWK "d" member is exactly that, base64url.
  const d = createPrivateKey(pair.privateKeyPem).export({ format: 'jwk' }).d;
  if (!d) throw new Error('Ed25519 private key export has no seed');
  return { publicKey: pair.publicKey, privateKey: d };
}

export class LicenceManager {
  private readonly store: LicenceStore;
  private readonly client: LicenceClient | null;
  private readonly rootKeySet: KeySet | null;
  private readonly rootKeySetError: string | null;
  private readonly logger: Logger;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly resolve: ReturnType<typeof createAccessResolver>;
  private readonly heartbeatIntervalMs: number;
  private readonly licenceIntervalMs: number;
  private reachable: boolean | null = null;
  /** Device clock minus the Center's Date at the last skew refusal; null = no clock diagnosis. */
  private clockSkewMs: number | null = null;
  private activating = false;
  private lastLicenceFetchAt = 0;
  private lastKeySyncAt = 0;
  private lastKeySetAlarmAt = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  // The revocation-verdict counter. The database is read once (a restart keeps the count); after
  // that this copy is the truth, so a write that fails while reads work cannot pin the count at 1.
  private revocationVerdicts: RevocationVerdicts | null = null;
  private verdictsLoaded = false;

  constructor(options: LicenceManagerOptions) {
    this.store = options.store;
    this.client = options.client;
    this.rootKeySet = options.rootKeySet;
    this.rootKeySetError = options.rootKeySetError ?? null;
    this.logger = options.logger;
    this.version = options.version.slice(0, 64) || '0.0.0';
    this.now = options.now ?? (() => new Date());
    this.resolve = createAccessResolver({
      safeModeAllowed: new Set(options.safeModeAllowed ?? []),
    });
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5 * 60 * 1000;
    this.licenceIntervalMs = options.licenceIntervalMs ?? DEFAULT_LICENCE_INTERVAL_MS;
    this.revalidateKeySet();
  }

  // ---- offline evaluation ---------------------------------------------------------------------

  /**
   * The key set licences are checked against: the stored one (re-validated from the root at
   * startup), else the pinned root. With no root pinned nothing is trusted, not even a stored
   * set: its authority came from a root this process can no longer check it against.
   */
  private trustedKeySet(): KeySet | null {
    if (!this.rootKeySet) return null;
    return this.store.getKeySet() ?? this.rootKeySet;
  }

  /**
   * Replays the stored key chain from the pinned root and keeps only what actually chains. The
   * database is not a trust anchor: a key set written into it by hand (or a different root
   * pinned since) must not be believed as is. Whatever does not chain falls back to the root.
   */
  private revalidateKeySet(): void {
    if (!this.rootKeySet || !this.store.getInstallationId()) return;
    let trusted = this.rootKeySet;
    const kept: SignedKeySet[] = [];
    try {
      for (const set of this.store.getKeyChain()) {
        const acceptance = acceptKeySet(set, trusted);
        if (acceptance.ok) {
          trusted = acceptance.keySet;
          kept.push(set);
        } else if (acceptance.reason !== 'stale_keyset') {
          break;
        }
      }
    } catch (err) {
      this.logger.error(
        { err },
        'Stored key chain could not be replayed; falling back to the root'
      );
      trusted = this.rootKeySet;
      kept.length = 0;
    }
    const stored = this.store.getKeySet();
    if (JSON.stringify(stored) !== JSON.stringify(trusted)) {
      if (stored) {
        this.logger.warn(
          'Stored key set does not chain from the pinned root; using what does (re-validated)'
        );
      }
      this.store.replaceKeySet(trusted, kept);
    }
  }

  private runEvaluation(): { evaluation: LicenseEvaluation | null; reason?: string } {
    const record = this.store.getRecord();
    if (record.revokedAt) return { evaluation: null, reason: 'installation_revoked' };
    // Unreadable stored state is corruption, never "no licence yet": the reason says so.
    if (record.corrupt) return { evaluation: null, reason: 'verifier_state_corrupt' };
    if (!record.installationId) return { evaluation: null, reason: 'not_activated' };
    if (!record.envelope) return { evaluation: null, reason: 'no_licence' };
    const keySet = this.trustedKeySet();
    if (!keySet) {
      return {
        evaluation: null,
        reason: this.rootKeySetError ? 'root_keyset_invalid' : 'no_trusted_keys',
      };
    }
    let memory: VerifierMemory;
    let evaluation: LicenseEvaluation;
    try {
      memory = this.store.getMemory();
      evaluation = evaluateLicense({
        envelope: record.envelope,
        installationId: record.installationId,
        keySet,
        memory,
        now: this.now(),
      });
    } catch (err) {
      // The SDK throws only on corrupt caller state (memory or trusted set). Fail closed.
      this.logger.error(
        { err },
        'Licence verifier state is corrupt; treating the licence as invalid'
      );
      return { evaluation: null, reason: 'verifier_state_corrupt' };
    }
    if (evaluation.state === 'INVALID' && evaluation.reason === 'expired_keyset') {
      this.alarmExpiredKeySet();
    }
    if (evaluation.state !== 'INVALID') {
      // The SDK hands back the memory to keep; persisting it after EVERY successful evaluation
      // is what makes highestRevision / maxIssuedAt survive a restart (rollback and replay guard).
      if (JSON.stringify(evaluation.memory) !== JSON.stringify(memory)) {
        this.store.saveMemory(evaluation.memory);
      }
    }
    return { evaluation };
  }

  /**
   * The trusted key set carries its own end (`expires_at`) and that has passed (kit 0.8+,
   * `expired_keyset`). This says nothing about the licence itself: it is not a verdict, the stored
   * licence is kept as it is, and the way out is a newer signed key set from `GET /v1/keys`
   * (fetched on the next tick, and on the apply path below). Until one is accepted the licence
   * cannot be verified, so the till stays locked (fail closed) and the lock reads "not valid".
   * The log line is the alarm; it repeats at most every ten minutes.
   */
  private alarmExpiredKeySet(): void {
    const at = this.now().getTime();
    if (at - this.lastKeySetAlarmAt < 10 * 60 * 1000) return;
    this.lastKeySetAlarmAt = at;
    this.logger.error(
      'The trusted key set has expired (expired_keyset); fetching a newer one from Centralni admin'
    );
  }

  /** A licence the current key set cannot settle: fetch the key chain and try once more. */
  private static needsKeys(evaluation: LicenseEvaluation): boolean {
    return (
      evaluation.state === 'INVALID' &&
      (evaluation.reason === 'unknown_key' || evaluation.reason === 'expired_keyset')
    );
  }

  /** Verifies the stored licence locally, right now. Never touches the network. */
  evaluate(): LicenceSnapshot {
    const { evaluation, reason } = this.runEvaluation();
    const record = this.store.getRecord();
    let secret: InstallationSecret | null = null;
    try {
      secret = this.store.readSecret();
    } catch {
      secret = null;
    }
    const payload = evaluation && evaluation.state !== 'INVALID' ? evaluation.payload : null;
    // A revoked installation sends nothing, so an older diagnosis would never clear: hide it.
    const clockSkewMs = record.revokedAt ? null : this.clockSkewMs;
    return {
      state: evaluation ? evaluation.state : 'INVALID',
      reason: evaluation
        ? evaluation.state === 'INVALID'
          ? evaluation.reason
          : undefined
        : reason,
      modules: payload ? [...payload.modules] : [],
      activated: Boolean(record.installationId),
      revoked: Boolean(record.revokedAt),
      installationId: record.installationId,
      revision: record.envelope?.payload?.revision ?? null,
      subscriptionStatus: payload?.subscription_status ?? null,
      lastSignedSubscriptionStatus: record.envelope?.payload?.subscription_status ?? null,
      expiryMode: payload?.expiry_mode ?? null,
      validUntil: payload?.valid_until ?? null,
      graceUntil: payload?.grace_until ?? null,
      limits: payload ? { ...payload.limits } : {},
      activationPending: Boolean(secret?.pendingActivationCode),
      activationError: record.activationError,
      lastRefreshAt: record.lastRefreshAt,
      lastRefreshError: record.lastRefreshError,
      lastContactAt: record.lastContactAt,
      centralAdminReachable: this.reachable,
      clockWrong: clockSkewMs !== null,
      clockSkewSeconds: clockSkewMs === null ? null : Math.round(clockSkewMs / 1000),
    };
  }

  /** Per-module, per-action decision through the SDK resolver (SPEC 7). */
  decide(module: string, action = 'use'): AccessDecision {
    const { evaluation } = this.runEvaluation();
    if (!evaluation) return { allowed: false, reason: 'invalid_license' };
    return this.resolve(evaluation, { module, action });
  }

  // ---- activation -----------------------------------------------------------------------------

  private auth(): InstallationAuth | null {
    const installationId = this.store.getInstallationId();
    if (!installationId) return null;
    const secret = this.store.readSecret();
    return secret ? { installationId, privateKey: secret.privateKey } : null;
  }

  /**
   * Activates this gateway with the code cloud-api obtained at pairing. The key pair and the
   * code are written to the private key file BEFORE the parent is called: if the call never
   * answers, the same code and key are retried (on start and with every heartbeat tick) until
   * the parent accepts or refuses -- the 72-hour code is not lost to a WAN blip.
   */
  async activate(code: string): Promise<ActivationOutcome> {
    const trimmed = code.trim();
    if (!trimmed) return { ok: false, retryable: false, message: 'Aktivacioni kod je prazan.' };
    if (this.activating) {
      return { ok: false, retryable: true, message: 'Aktivacija je već u toku.' };
    }
    const record = this.store.getRecord();
    if (record.installationId && !record.revokedAt) {
      return { ok: false, retryable: false, message: 'Gateway je već aktiviran.' };
    }
    this.activating = true;
    try {
      let secret = this.store.readSecret();
      // A revoked installation's key belongs to that installation; a new one gets a new key.
      if (!secret || record.revokedAt) {
        secret = {
          ...newInstallationKey(),
          pendingActivationCode: null,
          createdAt: this.now().toISOString(),
        };
      }
      secret = { ...secret, pendingActivationCode: trimmed };
      this.store.writeSecret(secret);

      if (!this.rootKeySet) {
        return this.activationFailed(this.rootKeySetError ?? MSG_NO_ROOT, true);
      }
      if (!this.client) return this.activationFailed(MSG_NO_URL, true);
      // The package refuses a trusted set whose issued_at it cannot read, but only AFTER the parent
      // has answered, with the code already spent. Check it now, while the code is still good.
      if (Number.isNaN(packageUtc(this.rootKeySet.issued_at))) {
        return this.activationFailed(MSG_ROOT_TIME, true);
      }

      let response;
      try {
        response = await this.client.activate(trimmed, secret.publicKey);
        this.reachable = true;
      } catch (err) {
        if (err instanceof ParentRefusal) {
          this.reachable = true;
          const retryable = RETRYABLE_ACTIVATION_CODES.has(err.code) || err.status === 429;
          if (!retryable) this.store.writeSecret({ ...secret, pendingActivationCode: null });
          return this.activationFailed(`Aktivacija nije uspela: ${err.message}`, retryable);
        }
        this.reachable = false;
        return this.activationFailed(MSG_UNAVAILABLE, true);
      }

      // The code is spent now, whatever follows: record the installation id no matter what, or
      // this gateway could never sign a request for the installation it just created. It is
      // written FIRST, before anything reads the answer, so an exception in the checks below (a
      // key set the package refuses, a failing disk write) cannot lose it. The licence is
      // fetched again at the next refresh when this is all that got stored.
      const at = this.now().toISOString();
      let recorded = false;
      try {
        this.store.saveActivation({
          installationId: response.installationId,
          envelope: null,
          keySet: this.rootKeySet,
          keyChain: [],
          memory: { ...EMPTY_MEMORY },
          at,
        });
        recorded = true;
        this.store.writeSecret({ ...secret, pendingActivationCode: null });
      } catch (err) {
        this.logger.error({ err, recorded }, 'Activation answer could not be stored');
        if (recorded) {
          // The installation id IS stored (only clearing the pending code failed): a retry would meet
          // 'already activated', so it is not offered. The next licence refresh fetches the licence.
          const stored = `Aktivacija je zabeležena, ali čuvanje nije završeno (${errorText(err)}); licenca se učitava pri sledećem osvežavanju.`;
          this.tryRecordActivationError(stored);
          return { ok: false, retryable: false, message: stored };
        }
        // Nothing was written: the code and the key stay pending, so the same pair is sent again and
        // the parent answers with the same installation.
        const message = `Aktivacija nije zabeležena (${errorText(err)}); gateway će ponoviti isti kod i ključ.`;
        this.tryRecordActivationError(message);
        return { ok: false, retryable: true, message };
      }
      try {
        let trusted = this.rootKeySet;
        const chain: SignedKeySet[] = [];
        const acceptance = acceptKeySet(response.keySet, trusted);
        if (acceptance.ok) {
          trusted = acceptance.keySet;
          chain.push(response.keySet);
        } else if (acceptance.reason !== 'stale_keyset') {
          this.logger.warn(
            { reason: acceptance.reason },
            'Key set from activation is not trusted by the pinned root; keeping the root'
          );
        }
        let evaluation = this.evaluateWith(
          response.license,
          response.installationId,
          trusted,
          EMPTY_MEMORY
        );
        if (LicenceManager.needsKeys(evaluation)) {
          const walked = await this.walkKeyChain(trusted);
          trusted = walked.keySet;
          chain.push(...walked.accepted);
          evaluation = this.evaluateWith(
            response.license,
            response.installationId,
            trusted,
            EMPTY_MEMORY
          );
        }
        if (evaluation.state === 'INVALID') {
          this.store.saveActivation({
            installationId: response.installationId,
            envelope: null,
            keySet: trusted,
            keyChain: chain,
            memory: { ...EMPTY_MEMORY },
            at,
          });
          const message = `Licenca dobijena pri aktivaciji nije prošla proveru (${evaluation.reason}).`;
          this.store.recordActivationError(message);
          this.logger.error(
            { reason: evaluation.reason },
            'Licence from activation failed verification'
          );
          return { ok: false, retryable: false, message };
        }
        this.store.saveActivation({
          installationId: response.installationId,
          envelope: response.license,
          keySet: trusted,
          keyChain: chain,
          memory: evaluation.memory,
          at,
        });
        this.clearVerdicts(); // a new installation starts without the old one's verdicts
        this.lastLicenceFetchAt = this.now().getTime();
        this.logger.info(
          { installationId: response.installationId, revision: response.license.payload.revision },
          'Gateway activated as a Centralni admin installation'
        );
        // Anchor the rollback guard on the server's clock straight away; not fatal if it fails.
        await this.heartbeat().catch(() => undefined);
        return { ok: true };
      } catch (err) {
        // The installation id is stored (recorded above); only the licence could not be read from
        // the answer. Not retryable here: the next licence refresh asks the parent for it.
        this.logger.error({ err, recorded }, 'Activation answer could not be processed');
        const message = `Aktivacija je primljena i instalacija je zabeležena, ali licenca iz odgovora nije obrađena (${errorText(err)}); gateway je preuzima pri sledećem osvežavanju.`;
        this.tryRecordActivationError(message);
        return { ok: false, retryable: false, message };
      }
    } finally {
      this.activating = false;
    }
  }

  /** The error is already being reported; a failing store must not replace it with a throw. */
  private tryRecordActivationError(message: string): void {
    try {
      this.store.recordActivationError(message);
    } catch (err) {
      this.logger.error({ err }, 'Activation error could not be stored');
    }
  }

  private activationFailed(message: string, retryable: boolean): ActivationOutcome {
    this.store.recordActivationError(message);
    this.logger.warn({ retryable }, `Licence activation failed: ${message}`);
    return { ok: false, retryable, message };
  }

  /** Uses an activation code a previous attempt could not get through, if there is one. */
  async retryPendingActivation(): Promise<void> {
    const record = this.store.getRecord();
    if (record.installationId && !record.revokedAt) return;
    let secret: InstallationSecret | null;
    try {
      secret = this.store.readSecret();
    } catch (err) {
      this.logger.error({ err }, 'Installation key file is unreadable');
      return;
    }
    if (secret?.pendingActivationCode) await this.activate(secret.pendingActivationCode);
  }

  // ---- refresh --------------------------------------------------------------------------------

  private evaluateWith(
    envelope: unknown,
    installationId: string,
    keySet: KeySet,
    memory: VerifierMemory
  ): LicenseEvaluation {
    return evaluateLicense({ envelope, installationId, keySet, memory, now: this.now() });
  }

  /**
   * Takes a licence from the parent (refresh or inbox) only if it verifies: signed by a trusted
   * key, for THIS installation, not older than one already seen. A rejected licence never
   * replaces the stored one. An authentic EXPIRED one does: a suspension must take effect.
   */
  async applyEnvelope(envelope: unknown): Promise<ApplyOutcome> {
    const installationId = this.store.getInstallationId();
    if (!installationId || !this.trustedKeySet()) return 'invalid';
    const first = this.evaluateWith(
      envelope,
      installationId,
      this.trustedKeySet()!,
      this.store.getMemory()
    );
    if (LicenceManager.needsKeys(first)) {
      if (first.state === 'INVALID' && first.reason === 'expired_keyset') this.alarmExpiredKeySet();
      // The only await on this path. Everything another apply, heartbeat or evaluation may have
      // stored meanwhile is re-read below, so this call cannot roll it back.
      await this.syncKeys();
    }
    // From here to the save there is no await: read, verify and store are one synchronous step
    // (and saveLicence additionally refuses to replace a newer revision, merging memory by max).
    const keySet = this.trustedKeySet();
    if (!keySet || this.store.getRecord().revokedAt) return 'invalid';
    const evaluation = this.evaluateWith(envelope, installationId, keySet, this.store.getMemory());
    if (evaluation.state === 'INVALID') {
      this.logger.warn({ reason: evaluation.reason }, 'Licence from Centralni admin not accepted');
      return evaluation.reason === 'stale_revision' ? 'stale' : 'invalid';
    }
    return this.store.saveLicence(envelope as LicenseEnvelope, evaluation.memory)
      ? 'applied'
      : 'stale';
  }

  /**
   * Walks `GET /v1/keys?since=` one accepted set at a time (SPEC 5.1). Pure: returns the
   * resulting set and the signed sets accepted on the way; the caller decides what to store.
   */
  private async walkKeyChain(start: KeySet): Promise<{ keySet: KeySet; accepted: SignedKeySet[] }> {
    const accepted: SignedKeySet[] = [];
    if (!this.client) return { keySet: start, accepted };
    let trusted = start;
    try {
      for (let page = 0; page < 10; page++) {
        const sets = await this.client.keySetsSince(trusted.issued_at);
        let progressed = false;
        for (const set of sets) {
          // No `now` on purpose, like the kit's own walkKeyChain: a set already past its own end
          // is still a link, and refusing it would stop the walk before the newer set behind it.
          // An expired trusted set is caught by evaluateLicense, not here.
          const acceptance = acceptKeySet(set, trusted);
          if (acceptance.ok) {
            trusted = acceptance.keySet;
            accepted.push(set);
            progressed = true;
          } else if (acceptance.reason !== 'stale_keyset') {
            this.logger.warn(
              { reason: acceptance.reason },
              'Key set in the chain refused; stopping'
            );
            break;
          }
        }
        if (!progressed) break;
      }
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'Could not fetch newer key sets');
    }
    return { keySet: trusted, accepted };
  }

  /** Walks from the trusted set and stores the result (only if newer than what is stored). */
  async syncKeys(): Promise<void> {
    const trusted = this.trustedKeySet();
    if (!trusted || !this.store.getInstallationId()) return;
    const walked = await this.walkKeyChain(trusted);
    if (walked.accepted.length > 0) this.store.saveKeySet(walked.keySet, walked.accepted);
  }

  // The three helpers never throw: a database error must neither crash the refresh cycle nor
  // unlock anything. When the counter cannot be read or written the in-memory mirror carries on,
  // so the count still advances toward the lock.
  private readVerdicts(): RevocationVerdicts | null {
    if (!this.verdictsLoaded) {
      try {
        const stored = this.store.getRevocationVerdicts();
        // A first read that failed may have left a count in memory: keep the higher one.
        if (!this.revocationVerdicts || (stored && stored.count >= this.revocationVerdicts.count)) {
          this.revocationVerdicts = stored;
        }
        this.verdictsLoaded = true;
      } catch (err) {
        this.logger.error({ err }, 'Could not read the revocation verdict counter; using memory');
      }
    }
    return this.revocationVerdicts;
  }

  private writeVerdicts(verdicts: RevocationVerdicts): void {
    this.revocationVerdicts = verdicts;
    try {
      this.store.saveRevocationVerdicts(verdicts);
    } catch (err) {
      this.logger.error({ err }, 'Could not store the revocation verdict counter');
    }
  }

  private clearVerdicts(): void {
    this.revocationVerdicts = null;
    this.verdictsLoaded = true; // memory says "none"; a stale row the clear missed must not return
    try {
      this.store.clearRevocationVerdicts();
    } catch (err) {
      this.logger.error({ err }, 'Could not clear the revocation verdict counter');
    }
  }

  /**
   * Device clock minus the Center's, when this refusal is a signature refusal (401
   * request_unauthenticated) whose HTTP Date is further from our own clock than CLOCK_WRONG_MIN_SKEW_MS; else null.
   * A missing or unreadable Date proves nothing, so it is null as well.
   */
  private clockSkewFromRefusal(err: ParentRefusal): number | null {
    if (err.status !== 401 || err.code !== 'request_unauthenticated' || !err.serverDate)
      return null;
    const server = Date.parse(err.serverDate);
    if (Number.isNaN(server)) return null;
    const skew = this.now().getTime() - server;
    return Math.abs(skew) > CLOCK_WRONG_MIN_SKEW_MS ? skew : null;
  }

  private handleCallError(err: unknown, at: string): void {
    // Re-derived from this call alone: any other outcome means "no clock diagnosis".
    this.clockSkewMs = null;
    if (err instanceof ParentRefusal) {
      this.reachable = true;
      if (err.code === 'installation_revoked') {
        // The refusal body is not signed: a mis-set CENTRAL_ADMIN_URL (another parent that does
        // not know this installation) would otherwise lock the till for good on one answer.
        // The lock needs REVOCATION_CONFIRM_COUNT consecutive verdicts spread over more than
        // REVOCATION_CONFIRM_SPAN_MS, none more than REVOCATION_MAX_GAP_MS after the previous;
        // any other answer from the parent starts the count again.
        const nowMs = this.now().getTime();
        const before = this.readVerdicts();
        // A pause longer than REVOCATION_MAX_GAP_MS ends the streak: this answer starts a new one.
        const streak = before && nowMs - before.lastAt <= REVOCATION_MAX_GAP_MS ? before : null;
        const seen = {
          firstAt: streak?.firstAt ?? nowMs,
          lastAt: nowMs,
          count: (streak?.count ?? 0) + 1,
        };
        this.writeVerdicts(seen);
        if (
          seen.count >= REVOCATION_CONFIRM_COUNT &&
          nowMs - seen.firstAt > REVOCATION_CONFIRM_SPAN_MS
        ) {
          this.store.markRevoked(at);
          this.store.recordRefresh(at, MSG_REVOKED, true);
          this.logger.error('Centralni admin reports this installation as revoked; hard lock');
          return;
        }
        this.store.recordRefresh(at, MSG_REVOKED_UNCONFIRMED, true);
        this.logger.warn(
          { verdicts: seen.count },
          'Centralni admin reported this installation as revoked; waiting for confirmation before locking'
        );
        return;
      }
      this.clearVerdicts();
      const skewMs = this.clockSkewFromRefusal(err);
      if (skewMs !== null) {
        this.clockSkewMs = skewMs;
        this.store.recordRefresh(at, MSG_CLOCK_WRONG, true);
        this.logger.warn(
          { skewSeconds: Math.round(skewMs / 1000) },
          'Centralni admin refused the signature and its Date shows this device clock is off'
        );
        return;
      }
      const message =
        err.code === 'request_unauthenticated'
          ? MSG_UNAUTHENTICATED
          : `${err.message} (${err.code})`;
      this.store.recordRefresh(at, message, true);
      this.logger.warn({ code: err.code, status: err.status }, 'Centralni admin refused a request');
      return;
    }
    this.reachable = false;
    const message =
      err instanceof ParentUnavailable ? err.message : 'Centralni admin nije dostupan';
    this.store.recordRefresh(at, message, false);
    this.logger.warn(`Licence refresh failed: ${message}`);
  }

  /**
   * lastServerTime only ever rises, and anything below it reads as a clock rollback, so one bad
   * value would lock the till until real time caught up. A serverTime more than a day ahead of
   * every time we otherwise trust (local clock, newest licence issued_at) is a glitch or a
   * forgery, not a clock: it is ignored, loudly.
   */
  private recordServerTime(serverTime: string): void {
    let maxIssuedAt: string | null = null;
    try {
      maxIssuedAt = this.store.getMemory().maxIssuedAt;
    } catch {
      maxIssuedAt = null;
    }
    const reference = Math.max(this.now().getTime(), maxIssuedAt ? Date.parse(maxIssuedAt) : 0);
    if (Date.parse(serverTime) > reference + MAX_SERVER_TIME_LEAD_MS) {
      this.logger.warn(
        { serverTime, reference: new Date(reference).toISOString() },
        'Heartbeat serverTime is more than 24 h ahead; ignored'
      );
      return;
    }
    this.store.raiseLastServerTime(serverTime);
  }

  /** POST /v1/heartbeat; records serverTime; pulls the licence when a newer revision exists. */
  async heartbeat(): Promise<void> {
    if (this.store.getRecord().revokedAt || !this.client) return;
    const auth = this.auth();
    if (!auth) {
      await this.retryPendingActivation();
      return;
    }
    const at = this.now().toISOString();
    let latestRevision: number | null;
    try {
      const answer = await this.client.heartbeat(auth, this.version);
      this.reachable = true;
      this.clockSkewMs = null;
      this.clearVerdicts();
      const serverTime = normalizeServerTime(answer.serverTime);
      if (serverTime) this.recordServerTime(serverTime);
      this.store.recordRefresh(at, null, true);
      latestRevision = answer.latestRevision;
    } catch (err) {
      this.handleCallError(err, at);
      return;
    }
    const held = this.store.getEnvelope()?.payload?.revision ?? null;
    const stale = this.intervalElapsed(this.lastLicenceFetchAt);
    // The Centralni admin re-signs a licence only on a GET and a revision rises only then, so a
    // heartbeat never announces it. While the till is locked for a reason a new licence ends (the
    // clock-rollback lock, an expired licence), ask every cycle (once per heartbeat; a 304 just
    // keeps the lock) instead of waiting out the licence interval: the owner who has just paid
    // should not stand at a locked till for up to one interval.
    if (
      (latestRevision !== null && (held === null || latestRevision > held)) ||
      stale ||
      this.isLockedUntilNewLicence()
    ) {
      await this.refreshLicence();
    }
  }

  /**
   * Whether a licence interval has passed since `since`. Checked only on heartbeat ticks, and the
   * time is recorded after the answer arrived, so the next-but-one tick lands a few hundred ms short
   * of a full interval and the fetch would slip to every third tick (15 min). Half a heartbeat of
   * margin keeps it on every second tick without ever fetching on two consecutive ticks.
   */
  private intervalElapsed(since: number): boolean {
    return this.now().getTime() - since >= this.licenceIntervalMs - this.heartbeatIntervalMs / 2;
  }

  /**
   * The stored licence, judged locally (no network), is one a renewal would end: the verifier's
   * clock_rollback verdict, or EXPIRED (past grace_until, or a suspended/cancelled status).
   */
  private isLockedUntilNewLicence(): boolean {
    const { evaluation } = this.runEvaluation();
    if (!evaluation) return false;
    return (
      evaluation.state === 'EXPIRED' ||
      (evaluation.state === 'INVALID' && evaluation.reason === 'clock_rollback')
    );
  }

  /** GET /v1/license with If-None-Match: the revision held. */
  async refreshLicence(): Promise<void> {
    if (this.store.getRecord().revokedAt || !this.client) return;
    const auth = this.auth();
    if (!auth) {
      await this.retryPendingActivation();
      return;
    }
    const at = this.now().toISOString();
    try {
      const held = this.store.getEnvelope()?.payload?.revision ?? null;
      const answer = await this.client.getLicence(auth, held);
      this.reachable = true;
      this.clockSkewMs = null;
      this.clearVerdicts();
      this.lastLicenceFetchAt = this.now().getTime();
      if (answer.status === 'not_modified') {
        this.store.recordRefresh(at, null, true);
        return;
      }
      const outcome = await this.applyEnvelope(answer.envelope);
      const error =
        outcome === 'applied'
          ? answer.refreshError
            ? `Centralni admin nije osvežio licencu: ${answer.refreshError}`
            : null
          : 'Licenca sa Centralnog admina nije prošla proveru; gateway zadržava prethodnu.';
      this.store.recordRefresh(at, error, true);
    } catch (err) {
      this.handleCallError(err, at);
    }
  }

  // ---- timers ---------------------------------------------------------------------------------

  /** Heartbeat every 5 minutes; the licence is pulled by the heartbeat (new revision or each licence interval). */
  start(): void {
    if (this.heartbeatTimer || !this.client) return;
    const tick = () => {
      // Tracked so a shutdown keeps the database open until a refresh already running settled.
      const cycle = (async () => {
        await this.retryPendingActivation();
        // Key rotations are picked up each licence interval even when no licence needs them yet, so a
        // gateway that is offline across a rotation does not depend on one unknown_key to catch up.
        // An expired trusted set is not left waiting for the next sync.
        // A database error here (SQLITE_BUSY) must not cost the heartbeat: log it, go on, and the
        // next tick looks again.
        let keysExpired = false;
        try {
          const { evaluation } = this.runEvaluation();
          keysExpired = evaluation?.state === 'INVALID' && evaluation.reason === 'expired_keyset';
        } catch (err) {
          this.logger.warn({ err }, 'Local licence evaluation failed before the refresh; retrying');
        }
        if (keysExpired || this.intervalElapsed(this.lastKeySyncAt)) {
          this.lastKeySyncAt = this.now().getTime();
          // Same as above: a failed key sync (SQLITE_BUSY, a parse error) must not skip the heartbeat.
          try {
            await this.syncKeys();
          } catch (err) {
            this.logger.warn({ err }, 'Key sync failed before the heartbeat; retrying later');
          }
        }
        await this.heartbeat();
      })().catch((err) => this.logger.error({ err }, 'Licence refresh cycle threw'));
      void inFlightWork.track('licence', cycle);
    };
    tick();
    this.heartbeatTimer = setInterval(tick, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}
