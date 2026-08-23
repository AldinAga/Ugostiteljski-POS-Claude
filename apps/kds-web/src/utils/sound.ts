/**
 * Zvučni signali za KDS koristeći Web Audio API.
 * Generišemo tonove programski - bez potrebe za audio fajlovima,
 * što je pouzdano za offline PWA upotrebu.
 */

let audioCtx: AudioContext | null = null;

function ensureCtx(): AudioContext | null {
  try {
    if (!audioCtx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume();
    }
    return audioCtx;
  } catch {
    return null;
  }
}

/** Kratki dvotonski "bip" za novu narudžbu. */
export function playNewOrderSound(): void {
  const ctx = ensureCtx();
  if (!ctx) return;
  beep(ctx, 880, 0, 0.18);
  beep(ctx, 1174.66, 0.2, 0.22);
}

/** Nizak ton za bump (preparing → ready). */
export function playBumpSound(): void {
  const ctx = ensureCtx();
  if (!ctx) return;
  beep(ctx, 523.25, 0, 0.12);
}

/** Kratki upozoravajući ton. */
export function playAlertSound(): void {
  const ctx = ensureCtx();
  if (!ctx) return;
  beep(ctx, 659.25, 0, 0.15);
  beep(ctx, 659.25, 0.2, 0.15);
}

function beep(ctx: AudioContext, frequency: number, delay: number, duration: number): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const start = ctx.currentTime + delay;

  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, start);

  // Envelope: brzi attack, sporiji release da ne "puca".
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.05);
}
