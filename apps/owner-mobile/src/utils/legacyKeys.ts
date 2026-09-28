/**
 * Storage keys used before the rename to SecureStore-valid names (see
 * constants/index.ts). Native never stored them (SecureStore threw), but web's
 * localStorage did, so a web install still carries the old session and theme.
 */
export const LEGACY_WEB_KEYS = [
  '@pos/auth_tokens',
  '@pos/user_data',
  '@pos/theme',
  '@pos/language',
  '@pos/push_token',
] as const;

type RemovableStorage = { removeItem(key: string): void };

/**
 * Best-effort, idempotent purge of the orphaned entries (an old bearer token
 * among them). Never throws: storage can be unavailable (private mode,
 * disabled cookies), and startup must not fail over housekeeping.
 */
export function purgeLegacyWebKeys(storage: RemovableStorage | null | undefined): void {
  if (!storage) return;
  for (const key of LEGACY_WEB_KEYS) {
    try {
      storage.removeItem(key);
    } catch {
      // best effort
    }
  }
}
