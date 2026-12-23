import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LICENCE_POLL_MS, startLicenceStatusPoll } from './licenceStatusPoll';
import { getLicenceLock, setLicenceLock, subscribeLicenceLock } from './licenceLock';

let fg = true;
const fgListeners = new Set<(a: boolean) => void>();
const poll = vi.fn(async () => ({}));

function start() {
  return startLicenceStatusPoll({
    poll,
    isLocked: () => getLicenceLock() !== null,
    subscribeLock: subscribeLicenceLock,
    isForeground: () => fg,
    subscribeForeground: (l) => {
      fgListeners.add(l);
      return () => fgListeners.delete(l);
    },
  });
}
const toggleFg = (active: boolean) => {
  fg = active;
  fgListeners.forEach((l) => l(active));
};

beforeEach(() => {
  vi.useFakeTimers();
  poll.mockClear();
  poll.mockImplementation(async () => ({}));
  fg = true;
  fgListeners.clear();
  setLicenceLock(null);
});
afterEach(() => {
  vi.useRealTimers();
  setLicenceLock(null);
});

describe('licence status poll', () => {
  it('never polls while no lock is active', () => {
    const stop = start();
    vi.advanceTimersByTime(LICENCE_POLL_MS * 3);
    toggleFg(false);
    toggleFg(true);
    expect(poll).not.toHaveBeenCalled();
    stop();
  });

  it('polls every 10 minutes while locked and stops when the lock lifts', () => {
    const stop = start();
    setLicenceLock('subscription_expired');
    vi.advanceTimersByTime(LICENCE_POLL_MS);
    expect(poll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LICENCE_POLL_MS);
    expect(poll).toHaveBeenCalledTimes(2);
    setLicenceLock(null);
    vi.advanceTimersByTime(LICENCE_POLL_MS * 3);
    expect(poll).toHaveBeenCalledTimes(2);
    stop();
  });

  it('polls once on return to foreground when locked, and not in the background', () => {
    const stop = start();
    setLicenceLock('no_entitlement');
    toggleFg(false);
    vi.advanceTimersByTime(LICENCE_POLL_MS * 2);
    expect(poll).not.toHaveBeenCalled();
    toggleFg(true);
    expect(poll).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a remembered lock at start asks the server at once, not after one interval', () => {
    setLicenceLock('licence_blocked');
    const stop = start();
    expect(poll).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a remembered lock at start in the background waits for the foreground', () => {
    setLicenceLock('licence_blocked');
    fg = false;
    const stop = start();
    expect(poll).not.toHaveBeenCalled();
    toggleFg(true);
    expect(poll).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a failed poll is swallowed and the lock stays', async () => {
    poll.mockImplementation(async () => {
      throw new Error('offline');
    });
    const stop = start();
    setLicenceLock('subscription_expired');
    toggleFg(true);
    await Promise.resolve();
    expect(getLicenceLock()).toBe('subscription_expired');
    stop();
  });

  // The licence-screen flag must not gate the poll (production runs with it off).
  it('the hook and navigator do not tie the poll to the licence flag (source guard)', () => {
    const read = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
    expect(read('licence/useLicenceStatusPoll.ts')).not.toMatch(/enabled|features/);
    expect(read('navigation/MainNavigator.tsx')).toMatch(/useLicenceStatusPoll\(\);/);
  });

  it('the stop function ends the timer', () => {
    const stop = start();
    setLicenceLock('subscription_expired');
    stop();
    vi.advanceTimersByTime(LICENCE_POLL_MS * 2);
    expect(poll).not.toHaveBeenCalled();
  });
});
