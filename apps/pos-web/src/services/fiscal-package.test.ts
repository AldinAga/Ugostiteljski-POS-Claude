import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_COMPLIANCE_MODE } from '@platform/fiscal-rs';

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: { post: vi.fn(), get: vi.fn() },
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('pos-web and @platform/fiscal-rs', () => {
  it("the unknown compliance mode is the package's fail-closed default", async () => {
    const { getFiscalComplianceMode, __resetComplianceModeCacheForTests } =
      await import('./fiscal');
    __resetComplianceModeCacheForTests();
    const { gatewayClient } = await import('@/api/gatewayClient');
    // Gateway unreachable and nothing cached: the answer is the package default.
    vi.mocked(gatewayClient.get).mockRejectedValueOnce(new Error('offline'));
    const mode = await getFiscalComplianceMode('tenant-x', 'location-x');
    expect(DEFAULT_COMPLIANCE_MODE).toBe('required');
    expect(mode).toBe(DEFAULT_COMPLIANCE_MODE);
  });

  it('pos-web imports only the browser-safe root entry', () => {
    // Built from pieces so this file does not match its own search.
    const pkg = '@platform/' + 'fiscal-rs';
    const own = path.join(here, 'fiscal-package.test.ts');
    const files = sourceFiles(srcRoot).filter((f) => f !== own);
    expect(files.length).toBeGreaterThan(50);

    const text = files.map((f) => readFileSync(f, 'utf8'));
    const subpathHits = text.filter((t) => t.includes(`${pkg}/`));
    const rootHits = text.filter((t) => t.includes(`${pkg}'`));
    expect(subpathHits).toHaveLength(0);
    expect(rootHits.length).toBeGreaterThanOrEqual(1);
  });
});
