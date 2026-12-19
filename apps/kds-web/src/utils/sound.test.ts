import { describe, it, expect, vi } from 'vitest';
import { installAudioUnlock } from './sound';

describe('installAudioUnlock', () => {
  it('creates and resumes the AudioContext on the first gesture only', () => {
    const resume = vi.fn();
    // vitest 4: a mock called with `new` needs a function or class implementation, not an arrow.
    const ctor = vi.fn(function () {
      return { state: 'suspended', resume };
    });
    vi.stubGlobal('AudioContext', ctor);
    (window as unknown as { AudioContext: unknown }).AudioContext = ctor;

    installAudioUnlock();
    expect(ctor).not.toHaveBeenCalled(); // nothing before a gesture

    window.dispatchEvent(new Event('pointerdown'));
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('pointerdown')); // listeners removed after the first
    window.dispatchEvent(new Event('keydown'));
    expect(ctor).toHaveBeenCalledTimes(1);
  });
});
