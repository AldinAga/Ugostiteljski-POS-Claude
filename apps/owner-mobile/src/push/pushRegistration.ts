import { classifyApiError, userFacingErrorText } from '../api/apiErrors';

export type Permission = 'granted' | 'denied' | 'undetermined';

export type PushStatus =
  | { state: 'registered' }
  | { state: 'denied' }
  | { state: 'permission_needed' }
  | { state: 'not_entitled' }
  | { state: 'unavailable'; reason: string }
  | { state: 'error'; reason: string };

/** Everything native/network is injected so the lifecycle is testable in node. */
export interface PushDeps {
  isDevice: boolean;
  platform: string;
  projectId: string | undefined;
  getPermission(): Promise<Permission>;
  requestPermission(): Promise<Permission>;
  getExpoToken(projectId: string): Promise<string>;
  postToken(body: { token: string; platform: 'android' | 'ios' | 'web' }): Promise<{ id: string }>;
  deleteToken(id: string): Promise<void>;
  saveTokenId(id: string): Promise<void>;
  readTokenId(): Promise<string | null>;
  clearTokenId(): Promise<void>;
}

/**
 * `ask` is true only when the owner just switched notifications on. Without it the OS
 * permission dialog is never shown (not at app start, not at login); a missing
 * permission is reported as `permission_needed` instead.
 */
export async function registerPush(d: PushDeps, opts: { ask?: boolean } = {}): Promise<PushStatus> {
  if (!d.isDevice) return { state: 'unavailable', reason: 'samo na telefonu' };
  if (d.platform !== 'android' && d.platform !== 'ios') {
    return { state: 'unavailable', reason: 'samo na telefonu' };
  }
  if (!d.projectId) return { state: 'unavailable', reason: 'EAS projectId nije podešen' };

  // Decide on the answer AFTER asking; the old hook acted on the pre-request
  // status, so a first-launch "Allow" was treated as a refusal.
  let permission = await d.getPermission();
  if (permission !== 'granted') {
    if (!opts.ask)
      return permission === 'denied' ? { state: 'denied' } : { state: 'permission_needed' };
    permission = await d.requestPermission();
  }
  if (permission !== 'granted') return { state: 'denied' };

  try {
    const token = await d.getExpoToken(d.projectId);
    const oldId = await d.readTokenId();
    const { id } = await d.postToken({ token, platform: d.platform });
    await d.saveTokenId(id);
    // A previous account (expired session, no logout) may have left its row. Drop it
    // only AFTER a successful POST, so a failed POST never leaves the device with no
    // registration, and never when the server returned the same row (same account).
    // shortcut: the server rejects a cross-account DELETE (404), so that case stays
    // open until the backend revokes the same Expo token elsewhere
    // (docs/owner-mobile-push-backend-needs.md, section 4).
    if (oldId && oldId !== id) {
      try {
        await d.deleteToken(oldId);
      } catch {
        // best effort, see above
      }
    }
    return { state: 'registered' };
  } catch (err) {
    switch (classifyApiError(err)) {
      case 'not_entitled':
        return { state: 'not_entitled' };
      case 'licence_locked':
        return {
          state: 'error',
          reason: 'licenca je istekla ili nije aktivna, obaveštenja su zaključana',
        };
      case 'forbidden':
        return { state: 'error', reason: 'nalog nema dozvolu za obaveštenja' };
      case 'offline':
        return { state: 'error', reason: 'nema internet konekcije' };
      case 'server':
        return { state: 'error', reason: 'server trenutno nije dostupan, pokušajte kasnije' };
      default:
        return {
          state: 'error',
          reason: userFacingErrorText(err, 'registracija nije uspela'),
        };
    }
  }
}

/** Flag OFF: nothing runs, no permission prompt and no request. Returns null then. */
export async function registerPushIfEnabled(
  enabled: boolean,
  makeDeps: () => PushDeps,
  opts?: { ask?: boolean }
): Promise<PushStatus | null> {
  return enabled ? registerPush(makeDeps(), opts) : null;
}

/**
 * Best effort: a failed DELETE must never keep someone signed in on a shared
 * phone. The stored id is forgotten regardless; the server also drops tokens
 * Expo reports as DeviceNotRegistered.
 */
export async function unregisterPush(d: PushDeps): Promise<void> {
  const id = await d.readTokenId();
  if (!id) return;
  try {
    await d.deleteToken(id);
  } catch {
    // intentionally swallowed, see above
  } finally {
    await d.clearTokenId();
  }
}

export function pushStatusLabel(s: PushStatus): string {
  switch (s.state) {
    case 'registered':
      return 'Uključena';
    case 'denied':
      return 'Odbijena – uključite ih u podešavanjima telefona';
    case 'permission_needed':
      return 'Čeka vašu dozvolu';
    case 'not_entitled':
      return 'Nije u vašem paketu (Starter i više)';
    case 'unavailable':
      return `Nije dostupno: ${s.reason}`;
    case 'error':
      return `Greška: ${s.reason}`;
  }
}
