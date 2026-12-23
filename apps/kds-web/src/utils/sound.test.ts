import { beforeEach, describe, it, expect, vi } from 'vitest';

type Sound = typeof import('./sound');

/** A fake AudioContext whose state the test drives; the module keeps one per import. */
function stubCtx(initial: 'suspended' | 'running') {
  const ctx = {
    state: initial as string,
    currentTime: 0,
    destination: {},
    resume: vi.fn(),
    createOscillator: vi.fn(() => ({
      type: '',
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    })),
    createGain: vi.fn(() => ({
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    })),
  };
  // vitest 4: a mock called with `new` needs a function or class implementation, not an arrow.
  const ctor = vi.fn(function () {
    return ctx;
  });
  (window as unknown as { AudioContext: unknown }).AudioContext = ctor;
  return { ctx, ctor };
}

let sound: Sound;
beforeEach(async () => {
  vi.resetModules();
  sound = await import('./sound');
});

describe('installAudioUnlock', () => {
  it('makes the context at install, so a locked one can be reported before any tap', () => {
    const { ctx, ctor } = stubCtx('suspended');
    sound.installAudioUnlock();
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(sound.isAudioLocked()).toBe(true);

    window.dispatchEvent(new Event('pointerdown'));
    expect(ctx.resume).toHaveBeenCalled();
    ctx.state = 'running';
    expect(sound.isAudioLocked()).toBe(false);
    expect(ctor).toHaveBeenCalledTimes(1);
  });

  it('keeps listening while the context is still suspended (a touch pointerdown is no activation)', () => {
    const { ctx } = stubCtx('suspended');
    sound.installAudioUnlock();
    ctx.resume.mockClear();
    window.dispatchEvent(new Event('pointerdown')); // resume refused: still suspended
    window.dispatchEvent(new Event('click')); // the tap's activation event
    expect(ctx.resume).toHaveBeenCalledTimes(2);

    ctx.state = 'running';
    window.dispatchEvent(new Event('touchend'));
    const calls = ctx.resume.mock.calls.length;
    window.dispatchEvent(new Event('keydown')); // unlocked: listeners are gone
    expect(ctx.resume.mock.calls.length).toBe(calls);
  });

  it('reports nothing to unlock where Web Audio does not exist', () => {
    (window as unknown as { AudioContext: unknown }).AudioContext = undefined;
    sound.installAudioUnlock();
    expect(sound.isAudioLocked()).toBe(false);
  });
});

describe('playNewOrderSound', () => {
  it('schedules no beep on a locked context (it would all sound at once on the first tap)', () => {
    const { ctx } = stubCtx('suspended');
    sound.playNewOrderSound();
    expect(ctx.createOscillator).not.toHaveBeenCalled();
  });

  it('beeps on an unlocked context', () => {
    const { ctx } = stubCtx('running');
    sound.playNewOrderSound();
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
  });
});
