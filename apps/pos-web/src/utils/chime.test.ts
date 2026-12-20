import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installChimeUnlock,
  isChimeEnabled,
  isChimeSuspended,
  playChime,
  resetChimeForTests,
  resumeChime,
  setChimeEnabled,
} from './chime';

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

  describe('Zvuk poziva setting', () => {
    beforeEach(() => localStorage.clear());

    it('is on by default and persists in local storage', () => {
      expect(isChimeEnabled()).toBe(true);
      setChimeEnabled(false);
      expect(localStorage.getItem('pos.callWaiterSound')).toBe('off');
      expect(isChimeEnabled()).toBe(false);
    });

    it('plays nothing while off', () => {
      setChimeEnabled(false);
      playChime();
      expect(created).toBe(0);
      setChimeEnabled(true);
      playChime();
      expect(created).toBe(1);
    });
  });

  it('reports a suspended context so the till can ask for a tap', () => {
    expect(isChimeSuspended()).toBe(true);
    expect(created).toBe(1);
    vi.stubGlobal('AudioContext', undefined);
    resetChimeForTests();
    expect(isChimeSuspended()).toBe(false);
  });

  it('resumeChime resumes the shared context', () => {
    resumeChime();
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
