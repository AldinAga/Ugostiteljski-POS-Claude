import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('DEMO oznaka: strukturne garancije', () => {
  it('clearSession gasi sondu pre brisanja sesije', () => {
    const src = read('stores/AuthContext.tsx');
    const body = src.slice(src.indexOf('const clearSession = useCallback('));
    expect(body.slice(0, body.indexOf('[removeItem]'))).toMatch(/demoProbeRef\.current\.reset\(\)/);
  });

  it('prijava resetuje oznaku pre nego što novi nalog postane aktivan', () => {
    const src = read('stores/AuthContext.tsx');
    const body = src.slice(src.indexOf('const persistSession = useCallback('));
    expect(body.slice(0, body.indexOf('[setItem, startDemoProbe]'))).toMatch(
      /demoProbeRef\.current\.reset\(\)/
    );
  });

  it('oznaka se ne može zatvoriti (nema dugmeta ni dodira)', () => {
    const src = read('components/DemoChip.tsx');
    expect(src).not.toMatch(/Pressable|TouchableOpacity|Button|onPress/);
  });

  it('RootNavigator crta oznaku samo za prijavljenog demo korisnika', () => {
    expect(read('navigation/RootNavigator.tsx')).toMatch(/isAuthenticated && isDemo/);
  });
});
