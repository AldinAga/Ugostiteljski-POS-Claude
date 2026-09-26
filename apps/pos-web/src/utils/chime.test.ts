import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChimeUnlock, playChime, resetChimeForTests } from './chime';

let created = 0;
const resume = vi.fn(() => Promise.resolve());

class FakeNode {
  frequency = { value: 0 };
  gain = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  connect() {
    return this;
  }
  start() {}
  stop() {}
}

class FakeAudioContext {
  state = 'suspended';
  currentTime = 0;
  destination = {};
  constructor() {
    created += 1;
  }
  resume = resume;
  createOscillator() {
    return new FakeNode();
  }
  createGain() {
    return new FakeNode();
  }
}

describe('chime', () => {
  beforeEach(() => {
    created = 0;
    resume.mockClear();
    resetChimeForTests();
    vi.stubGlobal('AudioContext', FakeAudioContext);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reuses one shared AudioContext across chimes', () => {
    playChime();
    playChime();
    playChime();
    expect(created).toBe(1);
  });

  it('resumes the shared context on the first pointerdown only', () => {
    installChimeUnlock();
    window.dispatchEvent(new Event('pointerdown'));
    window.dispatchEvent(new Event('pointerdown'));
    expect(created).toBe(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('stays silent when audio is unavailable', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(() => playChime()).not.toThrow();
  });
});
