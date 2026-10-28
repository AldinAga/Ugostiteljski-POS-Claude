/**
 * Whether this is probably a private (incognito) window.
 *
 * A private window forgets localStorage when it closes, and with it the screen's pairing: the
 * owner would approve it, and the next morning it would ask again. Browsers do not say so
 * directly; a private window gets a small storage quota (Chrome caps it near 100 MiB, against
 * gigabytes in a normal one), and some browsers refuse the storage APIs outright. It is a hint
 * for a banner, never a gate: a wrong guess must not keep a till from pairing.
 */
const PRIVATE_QUOTA_BYTES = 120 * 1024 * 1024;

export async function isProbablyPrivateWindow(): Promise<boolean> {
  try {
    const probe = '__private_window_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
  } catch {
    return true;
  }
  const estimate = navigator.storage?.estimate;
  if (typeof estimate !== 'function') return false;
  try {
    const { quota } = await navigator.storage.estimate();
    return typeof quota === 'number' && quota < PRIVATE_QUOTA_BYTES;
  } catch {
    return true;
  }
}
