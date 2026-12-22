import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOARD_CACHE_PREFIX, clearBoardCaches, KDS_API_CACHE_NAME } from './clearBoardCaches';

describe('clearBoardCaches', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('drops our saved boards and the service worker API cache, nothing of the till', () => {
    const del = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: del });
    localStorage.setItem(`${BOARD_CACHE_PREFIX}x`, '{}');
    localStorage.setItem('pos_till_thing', '1');

    clearBoardCaches();

    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('kds-session-api-v2');
    expect(KDS_API_CACHE_NAME).toBe('kds-session-api-v2');
    expect(localStorage.getItem(`${BOARD_CACHE_PREFIX}x`)).toBeNull();
    expect(localStorage.getItem('pos_till_thing')).toBe('1');
  });

  it('works without Cache Storage (jsdom, an older browser, a plain-http origin)', () => {
    expect('caches' in globalThis).toBe(false);
    localStorage.setItem(`${BOARD_CACHE_PREFIX}x`, '{}');
    expect(() => clearBoardCaches()).not.toThrow();
    expect(localStorage.getItem(`${BOARD_CACHE_PREFIX}x`)).toBeNull();
  });

  it('a refused cache delete neither throws nor rejects unhandled', async () => {
    const del = vi.fn().mockRejectedValue(new Error('SecurityError'));
    vi.stubGlobal('caches', { delete: del });
    expect(() => clearBoardCaches()).not.toThrow();
    await Promise.resolve();
    expect(del).toHaveBeenCalled();

    vi.stubGlobal('caches', {
      delete: () => {
        throw new Error('sync');
      },
    });
    expect(() => clearBoardCaches()).not.toThrow();
  });
});
