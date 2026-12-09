import { describe, expect, it } from 'vitest';
import { ALL_MODULES } from './registry';
import { buildPosManifest } from './manifest';

const KEY_RE = /^[a-z][a-z0-9_.]{1,63}$/;
const CORE = ['identity', 'tenancy', 'modules', 'subscription'];

describe('buildPosManifest', () => {
  const manifest = buildPosManifest('1.2.3');

  it('carries the given version and the hard_lock expiry mode', () => {
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.expiry_modes).toEqual(['hard_lock']);
  });

  it('lists exactly the 18 registry modules, 4 of them core', () => {
    expect(Object.keys(ALL_MODULES)).toHaveLength(18);
    expect(manifest.modules.map((m) => m.key).sort()).toEqual(Object.keys(ALL_MODULES).sort());
    expect(
      manifest.modules
        .filter((m) => m.core)
        .map((m) => m.key)
        .sort()
    ).toEqual([...CORE].sort());
  });

  it('makes every non-core module remotely toggleable and locks the core ones', () => {
    for (const m of manifest.modules) {
      expect(m.remote_toggle).toBe(!m.core);
      expect(m.required_by_profile).toEqual([]);
    }
  });

  it('mirrors registry dependencies and only references modules in the list', () => {
    const keys = new Set(manifest.modules.map((m) => m.key));
    for (const m of manifest.modules) {
      expect(m.depends_on).toEqual([
        ...ALL_MODULES[m.key as keyof typeof ALL_MODULES].dependencies,
      ]);
      for (const dep of m.depends_on) expect(keys.has(dep)).toBe(true);
    }
  });

  it('keeps core modules independent of non-core ones (Centralni admin rejects otherwise)', () => {
    const byKey = new Map(manifest.modules.map((m) => [m.key, m]));
    for (const m of manifest.modules.filter((x) => x.core)) {
      for (const dep of m.depends_on) expect(byKey.get(dep)?.core).toBe(true);
    }
  });

  it('has no dependency cycles', () => {
    const byKey = new Map(manifest.modules.map((m) => [m.key, m.depends_on]));
    const state = new Map<string, 1 | 2>();
    const visit = (k: string): void => {
      if (state.get(k) === 2) return;
      expect(state.get(k), `cycle through ${k}`).not.toBe(1);
      state.set(k, 1);
      for (const d of byKey.get(k) ?? []) visit(d);
      state.set(k, 2);
    };
    for (const k of byKey.keys()) visit(k);
  });

  it('uses keys accepted by the Centralni admin key pattern', () => {
    for (const m of manifest.modules) expect(m.key).toMatch(KEY_RE);
    for (const l of manifest.limit_types) expect(l.key).toMatch(KEY_RE);
  });

  it('gives every module a Serbian name and description', () => {
    for (const m of manifest.modules) {
      expect(m.name.length).toBeGreaterThan(0);
      expect(m.description?.length ?? 0).toBeGreaterThan(0);
      // The registry names are English; a leaked one means the Serbian text was never written.
      expect(m.name).not.toBe(ALL_MODULES[m.key as keyof typeof ALL_MODULES].name);
    }
  });

  it('declares the locations, devices and users limits', () => {
    expect(manifest.limit_types.map((l) => [l.key, l.name])).toEqual([
      ['locations', 'Lokacije'],
      ['devices', 'Uređaji'],
      ['users', 'Korisnici'],
    ]);
  });

  it('contains only fields the contract accepts (unknown fields are rejected upstream)', () => {
    expect(Object.keys(manifest).sort()).toEqual([
      'expiry_modes',
      'limit_types',
      'modules',
      'version',
    ]);
    for (const m of manifest.modules) {
      expect(Object.keys(m).sort()).toEqual([
        'core',
        'depends_on',
        'description',
        'key',
        'name',
        'remote_toggle',
        'required_by_profile',
      ]);
    }
    for (const l of manifest.limit_types)
      expect(Object.keys(l).sort()).toEqual(['key', 'name', 'unit']);
  });
});
