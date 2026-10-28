import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProbablyPrivateWindow } from './privateWindow';

const MiB = 1024 * 1024;

function stubEstimate(estimate: (() => Promise<{ quota?: number }>) | undefined) {
  vi.stubGlobal('navigator', { ...navigator, storage: estimate ? { estimate } : undefined });
}

describe('isProbablyPrivateWindow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('a quota below 120 MiB is a private window', async () => {
    stubEstimate(async () => ({ quota: 100 * MiB }));
    expect(await isProbablyPrivateWindow()).toBe(true);
  });

  it('a normal quota is not', async () => {
    stubEstimate(async () => ({ quota: 120 * MiB }));
    expect(await isProbablyPrivateWindow()).toBe(false);
    stubEstimate(async () => ({ quota: 50_000 * MiB }));
    expect(await isProbablyPrivateWindow()).toBe(false);
  });

  it('a storage estimate that throws counts as private', async () => {
    stubEstimate(async () => {
      throw new Error('denied');
    });
    expect(await isProbablyPrivateWindow()).toBe(true);
  });

  it('localStorage that refuses a write counts as private', async () => {
    stubEstimate(async () => ({ quota: 50_000 * MiB }));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(await isProbablyPrivateWindow()).toBe(true);
  });

  it('no storage API at all is no evidence either way: not private', async () => {
    stubEstimate(undefined);
    expect(await isProbablyPrivateWindow()).toBe(false);
  });
});
