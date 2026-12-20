import { classifyApiError } from '../api/apiErrors';

export type Permission = 'granted' | 'denied' | 'undetermined';

export type PushStatus =
  | { state: 'registered' }
  | { state: 'denied' }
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

export async function registerPush(d: PushDeps): Promise<PushStatus> {
  if (!d.isDevice) return { state: 'unavailable', reason: 'samo na telefonu' };
  if (d.platform !== 'android' && d.platform !== 'ios') {
    return { state: 'unavailable', reason: 'samo na telefonu' };
  }
  if (!d.projectId) return { state: 'unavailable', reason: 'EAS projectId nije podešen' };

  // Decide on the answer AFTER asking; the old hook acted on the pre-request
  // status, so a first-launch "Allow" was treated as a refusal.
  let permission = await d.getPermission();
  if (permission !== 'granted') permission = await d.requestPermission();
  if (permission !== 'granted') return { state: 'denied' };

  try {
    const token = await d.getExpoToken(d.projectId);
    // A previous account on this device (expired session, no logout) may have
    // left its row behind; drop it first so it stops receiving this device's pushes.
    await unregisterPush(d);
    const { id } = await d.postToken({ token, platform: d.platform });
    await d.saveTokenId(id);
    return { state: 'registered' };
  } catch (err) {
    switch (classifyApiError(err)) {
      case 'not_entitled':
        return { state: 'not_entitled' };
      case 'forbidden':
        return { state: 'error', reason: 'nalog nema dozvolu za obaveštenja' };
      case 'offline':
        return { state: 'error', reason: 'nema internet konekcije' };
      default:
        return {
          state: 'error',
          reason: err instanceof Error ? err.message : 'registracija nije uspela',
        };
    }
  }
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
    case 'not_entitled':
      return 'Nije u vašem paketu (Starter i više)';
    case 'unavailable':
      return `Nije dostupno: ${s.reason}`;
    case 'error':
      return `Greška: ${s.reason}`;
  }
}
