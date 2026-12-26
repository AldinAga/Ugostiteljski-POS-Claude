type AudioContextCtor = typeof AudioContext;

let ctx: AudioContext | null = null;
let unlockInstalled = false;

function contextCtor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
  );
}

/** One context for the page's lifetime: browsers cap how many can exist at once. */
function getContext(): AudioContext | null {
  if (ctx) return ctx;
  const Ctx = contextCtor();
  if (!Ctx) return null;
  ctx = new Ctx();
  return ctx;
}

/**
 * Autoplay policy starts a context suspended until a user gesture. The first
 * tap or key press on the till (the PIN login at the latest) resumes it, so a
 * request arriving later can actually sound.
 */
export function installChimeUnlock(): void {
  if (unlockInstalled || typeof window === 'undefined') return;
  unlockInstalled = true;
  const unlock = () => {
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
    try {
      void getContext()
        ?.resume()
        .catch(() => undefined);
    } catch {
      // Silent: the visual cues carry the notification.
    }
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
}

const SOUND_KEY = 'pos.callWaiterSound';

/** „Zvuk poziva“, a per-device setting; on unless explicitly switched off. */
export function isChimeEnabled(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setChimeEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SOUND_KEY, enabled ? 'on' : 'off');
  } catch {
    // Storage blocked: the setting simply does not persist.
  }
}

/** True when a chime would be silent until someone touches the screen. */
export function isChimeSuspended(): boolean {
  try {
    return getContext()?.state === 'suspended';
  } catch {
    return false;
  }
}

/** Called from a tap on the „Dodirnite za zvuk“ bar. */
export function resumeChime(): void {
  try {
    void getContext()
      ?.resume()
      .catch(() => undefined);
  } catch {
    // Silent: the visual cues carry the notification.
  }
}

/**
 * Short two-note chime for a new guest request. Best-effort: any failure is
 * swallowed because the toast and badge still show.
 */
export function playChime(): void {
  try {
    if (!isChimeEnabled()) return;
    const audio = getContext();
    if (!audio) return;
    if (audio.state === 'suspended') void audio.resume().catch(() => undefined);
    const now = audio.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.2, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.14 + 0.25);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.3);
    });
  } catch {
    // No audio is acceptable; the visual cues carry the notification.
  }
}

/** Test-only: forget the shared context and the unlock listeners' installed flag. */
export function resetChimeForTests(): void {
  ctx = null;
  unlockInstalled = false;
}
