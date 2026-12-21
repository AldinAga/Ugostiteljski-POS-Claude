import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { parseFiscalProduction, type Config } from './index.js';
import { registerHealthRoutes } from '../api/health.js';

describe('parseFiscalProduction', () => {
  it("is on for '1' and off for an absent or empty value", () => {
    expect(parseFiscalProduction('1')).toBe(true);
    expect(parseFiscalProduction(undefined)).toBe(false);
    expect(parseFiscalProduction('')).toBe(false);
  });

  it.each(['true', 'yes', 'TRUE', '0', ' 1', 'on'])(
    'refuses %j instead of silently treating it as off',
    (raw) => {
      expect(() => parseFiscalProduction(raw)).toThrow(/FISCAL_PRODUCTION/);
    }
  );
});

describe('GET /health reports the mock-profile guard', () => {
  async function healthWith(fiscalProduction: string | undefined) {
    const app = Fastify();
    const hardLock = {
      getStatus: async () => ({
        isLocked: false,
        reason: null,
        reasonCode: null,
        cloudReachable: true,
      }),
    };
    registerHealthRoutes(
      app,
      { FISCAL_PRODUCTION: fiscalProduction } as unknown as Config,
      hardLock as never,
      {} as never
    );
    const res = await app.inject({ method: 'GET', url: '/health' });
    await app.close();
    return res.json() as { mockProfileGuard: string };
  }

  it("says 'on' when FISCAL_PRODUCTION=1 and 'off' otherwise", async () => {
    expect((await healthWith('1')).mockProfileGuard).toBe('on');
    expect((await healthWith(undefined)).mockProfileGuard).toBe('off');
  });
});
