import { describe, expect, it, vi } from 'vitest';
import { THEME_CONFIG } from '../constants';
import { contrastRatio } from './contrast';
import {
  createDemoProbe,
  DEMO_A11Y_LABEL,
  DEMO_LABEL,
  demoChipPresentation,
  parseIsDemo,
} from './demoTenant';

describe('parseIsDemo', () => {
  it('je true samo za tenant.isDemo === true', () => {
    expect(parseIsDemo({ tenant: { isDemo: true } })).toBe(true);
  });
  it.each([
    null,
    undefined,
    'x',
    {},
    { tenant: null },
    { tenant: {} },
    { tenant: { isDemo: false } },
    { tenant: { isDemo: 'true' } },
    { tenant: { isDemo: 1 } },
  ])('je false za %j', (me) => {
    expect(parseIsDemo(me)).toBe(false);
  });
});

describe.each(['light', 'dark'] as const)('demoChipPresentation (%s tema)', (mode) => {
  const colors = THEME_CONFIG[mode].colors;

  it('ne crta ništa kad nije demo', () => {
    expect(demoChipPresentation(false, colors)).toBeNull();
  });

  it('crta DEMO sa pristupačnom labelom', () => {
    const p = demoChipPresentation(true, colors);
    expect(p?.label).toBe(DEMO_LABEL);
    expect(p?.accessibilityLabel).toBe('Demo restoran — podaci nisu stvarni');
    expect(DEMO_A11Y_LABEL).toBe(p?.accessibilityLabel);
  });

  it('kontrast teksta oznake je najmanje 4,5:1', () => {
    const p = demoChipPresentation(true, colors)!;
    expect(contrastRatio(p.color, p.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('createDemoProbe', () => {
  it('prikazuje oznaku samo kad /auth/me kaže isDemo true', async () => {
    const seen: boolean[] = [];
    const probe = createDemoProbe((v) => seen.push(v));
    await probe.start(async () => ({ tenant: { isDemo: true } }));
    expect(seen).toEqual([true]);
  });

  it('neuspeh /auth/me daje "nema oznake"', async () => {
    const onChange = vi.fn();
    await createDemoProbe(onChange).start(async () => {
      throw new Error('mreža');
    });
    expect(onChange.mock.calls).toEqual([[false]]);
  });

  it('isDemo false ne pali oznaku', async () => {
    const onChange = vi.fn();
    await createDemoProbe(onChange).start(async () => ({ tenant: { isDemo: false } }));
    expect(onChange.mock.calls).toEqual([[false]]);
  });

  it('reset gasi oznaku odmah', async () => {
    const seen: boolean[] = [];
    const probe = createDemoProbe((v) => seen.push(v));
    await probe.start(async () => ({ tenant: { isDemo: true } }));
    probe.reset();
    expect(seen).toEqual([true, false]);
  });

  it('spor odgovor demo naloga posle odjave ne pali oznaku pravom nalogu', async () => {
    const seen: boolean[] = [];
    const probe = createDemoProbe((v) => seen.push(v));
    let release!: (v: unknown) => void;
    const slow = probe.start(() => new Promise((r) => (release = r)));
    probe.reset(); // odjava dok je /auth/me još u letu
    release({ tenant: { isDemo: true } });
    await slow;
    expect(seen).toEqual([false]);
  });

  it('noviji start poništava stariji', async () => {
    const seen: boolean[] = [];
    const probe = createDemoProbe((v) => seen.push(v));
    let releaseOld!: (v: unknown) => void;
    const old = probe.start(() => new Promise((r) => (releaseOld = r)));
    await probe.start(async () => ({ tenant: { isDemo: false } }));
    releaseOld({ tenant: { isDemo: true } });
    await old;
    expect(seen).toEqual([false]);
  });
});
